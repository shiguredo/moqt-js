import { validateTrackNamespaceForSend } from "moqt-js";
import { parseTrackNamespace } from "../../../src/fullTrackName.ts";

export const TRACK_KINDS = ["audio", "video", "events"] as const;
export type TrackKind = (typeof TRACK_KINDS)[number];
export const TRACK_LABELS = { audio: "Audio", video: "Video", events: "Events" } as const;

// チェックと欄の値は独立させる。チェックを外しても入力は残し、開始時には使わない。
export interface TrackRow {
  publish: boolean;
  publishNamespace: string;
  subscribe: boolean;
  subscribeNamespaces: string[];
}
export type CustomTracks = Record<TrackKind, TrackRow>;

/** 1 方向の 1 つの Catalog を共有するトラック。接続は全グループで共通。 */
export interface CustomTrackGroup extends Record<TrackKind, boolean> {
  namespace: string[];
}

export function emptyCustomTracks(): CustomTracks {
  const row = (): TrackRow => ({
    publish: false,
    publishNamespace: "",
    subscribe: false,
    subscribeNamespaces: [],
  });
  return { audio: row(), video: row(), events: row() };
}

export function selectCustomTracks(tracks: CustomTracks, checked: boolean): CustomTracks {
  const result = { ...tracks };
  for (const kind of TRACK_KINDS) {
    result[kind] = { ...tracks[kind], publish: checked, subscribe: checked };
  }
  return result;
}

/** URL とデバッグ用の設定には、チェックを外した欄の入力を含めない。 */
export function selectedCustomNamespaces(
  tracks: CustomTracks,
  fixedNamespace: string | null = null,
) {
  const result: Record<string, string | string[]> = {};
  for (const kind of TRACK_KINDS) {
    const row = tracks[kind];
    const label = TRACK_LABELS[kind];
    if (row.publish) result[`publish${label}`] = fixedNamespace ?? row.publishNamespace;
    if (row.subscribe) {
      result[`subscribe${label}`] =
        fixedNamespace === null ? [...row.subscribeNamespaces] : [fixedNamespace];
    }
  }
  return result;
}

/** 同じ種類の複数の購読先はクエリの同名キーを繰り返して表す。空の欄と未選択を区別する。 */
export function appendCustomTracks(params: URLSearchParams, tracks: CustomTracks): void {
  for (const [key, value] of Object.entries(selectedCustomNamespaces(tracks))) {
    if (typeof value === "string") params.set(key, value);
    else for (const name of value.length === 0 ? [""] : value) params.append(key, name);
  }
}

export function parseCustomTracks(params: URLSearchParams): CustomTracks {
  const tracks = emptyCustomTracks();
  for (const kind of TRACK_KINDS) {
    const label = TRACK_LABELS[kind];
    const name = params.get(`publish${label}`);
    const names = params.getAll(`subscribe${label}`);
    tracks[kind] = {
      publish: name !== null,
      publishNamespace: name ?? "",
      subscribe: names.length > 0,
      subscribeNamespaces: [...new Set(names.filter(Boolean))],
    };
  }
  return tracks;
}

/** 入力中の名前空間は開始前に検証し、失敗した行と方向を画面に示す。 */
export function buildCustomPlan(tracks: CustomTracks, fixedNamespace: string | null = null) {
  const publish = new Map<string, CustomTrackGroup>();
  const subscribe = new Map<string, CustomTrackGroup>();
  function add(groups: Map<string, CustomTrackGroup>, kind: TrackKind, name: string): void {
    // parseTrackNamespace は規定外のエスケープも拒否するため、解析できた表記は一意。
    const key = fixedNamespace ?? name;
    try {
      if (fixedNamespace === null && !name) throw new Error("Enter a track namespace.");
      let group = groups.get(key);
      if (!group) {
        const namespace = parseTrackNamespace(key);
        validateTrackNamespaceForSend(namespace);
        group = { namespace, audio: false, video: false, events: false };
        groups.set(key, group);
      }
      group[kind] = true;
    } catch (error) {
      const direction = groups === publish ? "Publish" : "Subscribe";
      throw new Error(
        `${TRACK_LABELS[kind]} ${direction}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  for (const kind of TRACK_KINDS) {
    const row = tracks[kind];
    if (row.publish) add(publish, kind, row.publishNamespace);
    if (row.subscribe) {
      const names = row.subscribeNamespaces;
      for (const name of names.length === 0 ? [""] : names) add(subscribe, kind, name);
    }
  }
  return { publish: [...publish.values()], subscribe: [...subscribe.values()] };
}
