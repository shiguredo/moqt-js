import { C4M, CATALOG_TRACK_NAME, validateTrackNamespaceForSend } from "moqt-js";
import { parseTrackNamespace } from "../../../src/fullTrackName.ts";
import { EVENT_TRACK_NAME } from "./eventTimeline";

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

export interface CustomTrackAccess {
  claim: C4M.MoqtClaim;
  audio: string;
  video: string;
}

/** 1 方向の 1 つの Catalog を共有するトラック。接続は全グループで共通。 */
export interface CustomTrackGroup extends Record<TrackKind, boolean> {
  namespace: string[];
  /** 接続先の CAT と開始時の名前。未指定のときだけトラックの制限がない。 */
  access?: CustomTrackAccess;
}

const encoder = new TextEncoder();

/**
 * draft-ietf-moq-c4m-02 §2.1 のスコープを Full Track Name 単位で照合する。
 * ドラフトの改版で変わり得る照合規則はライブラリに任せる。ここでは設定を絞るだけで、
 * 署名や有効期限を含む認可判断は接続先の relay が行う。
 */
export function catAllowsTrack(
  claim: C4M.MoqtClaim,
  action: C4M.MoqtAction,
  namespace: string[],
  name: string,
): boolean {
  return C4M.moqtClaimAuthorize(
    claim,
    action,
    namespace.map((field) => encoder.encode(field)),
    encoder.encode(name),
  );
}

// 既定の名前は対応する行が使う。特に Catalog 自体の許可でメディアを選べてはならない。
function isMediaName(kind: "audio" | "video", name: string): boolean {
  return (
    name.length > 0 &&
    name !== CATALOG_TRACK_NAME &&
    name !== EVENT_TRACK_NAME &&
    (name === kind || (name !== "audio" && name !== "video"))
  );
}

/**
 * CAT は音声と映像の区別を持たない。既定名以外の完全一致はどちらの欄でも選択できる。
 * 前方一致、後方一致、名前指定なしでは候補を列挙できないため、入力値を個別に照合する。
 */
function mediaNameChoices(claim: C4M.MoqtClaim, namespace: string[]) {
  const fields = namespace.map((field) => encoder.encode(field));
  const names = new Set<string>();
  const decoder = new TextDecoder();
  for (const action of ["Publish", "Subscribe"] as const) {
    if (!catAllowsTrack(claim, action, namespace, CATALOG_TRACK_NAME)) continue;
    for (const scope of claim.scopes) {
      // パターン自身は exact / prefix / suffix のどれにも一致する。方向と名前空間の
      // 照合規則をここに複製せず、該当するスコープだけを取り出す。
      if (!C4M.moqtScopeAllows(scope, action, fields, scope.track?.pattern ?? new Uint8Array()))
        continue;
      if (scope.track?.type !== "exact") return { audio: null, video: null };
      const name = decoder.decode(scope.track.pattern);
      // UTF-8 文字列にできない名前を変換後の別名で案内しない。
      if (C4M.moqtScopeAllows(scope, action, fields, encoder.encode(name))) names.add(name);
    }
  }
  return {
    audio: [...names].filter((name) => isMediaName("audio", name)),
    video: [...names].filter((name) => isMediaName("video", name)),
  };
}

// Custom は Events 単独でも同じ方向で Catalog を送受信する。購読の実名は
// Catalog を受信するまで決まらないので、受信後にも必ず実名で絞り込む。
function allowsKind(
  access: CustomTrackAccess,
  action: "Publish" | "Subscribe",
  namespace: string[],
  kind: TrackKind,
): boolean {
  const { claim } = access;
  if (!catAllowsTrack(claim, action, namespace, CATALOG_TRACK_NAME)) return false;
  const name = kind === "events" ? EVENT_TRACK_NAME : access[kind];
  if (kind !== "events" && !isMediaName(kind, name)) return false;
  return catAllowsTrack(claim, action, namespace, name);
}

/** チェック欄と全選択、共有 URL 復元のすべてに同じ制限を適用する。 */
export function resolveCustomTracks(
  tracks: CustomTracks,
  fixedNamespace: string | null,
  access: CustomTrackAccess | undefined,
  pending: boolean,
) {
  if (pending || (access && fixedNamespace === null)) {
    const none = selectCustomTracks(tracks, false);
    return { allowed: none, tracks: none, names: undefined };
  }
  const allowed = selectCustomTracks(tracks, true);
  if (!access || fixedNamespace === null) return { allowed, tracks, names: undefined };
  const namespace = parseTrackNamespace(fixedNamespace);
  const selected = { ...tracks };
  for (const kind of TRACK_KINDS) {
    const publish = allowsKind(access, "Publish", namespace, kind);
    const subscribe = allowsKind(access, "Subscribe", namespace, kind);
    const row = tracks[kind];
    allowed[kind] = { ...row, publish, subscribe };
    selected[kind] = {
      ...row,
      publish: publish && row.publish,
      subscribe: subscribe && row.subscribe,
    };
  }
  return { allowed, tracks: selected, names: mediaNameChoices(access.claim, namespace) };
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
export function appendCustomTracks(
  params: URLSearchParams,
  tracks: CustomTracks,
  fixedNamespace: string | null = null,
): void {
  for (const [key, value] of Object.entries(selectedCustomNamespaces(tracks, fixedNamespace))) {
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
export function buildCustomPlan(
  tracks: CustomTracks,
  fixedNamespace: string | null = null,
  access?: CustomTrackAccess,
) {
  const publish = new Map<string, CustomTrackGroup>();
  const subscribe = new Map<string, CustomTrackGroup>();
  function add(groups: Map<string, CustomTrackGroup>, kind: TrackKind, name: string): void {
    // parseTrackNamespace は規定外のエスケープも拒否するため、解析できた表記は一意。
    const key = fixedNamespace ?? name;
    const direction = groups === publish ? "Publish" : "Subscribe";
    try {
      if (fixedNamespace === null && !name) throw new Error("Enter a track namespace.");
      let group = groups.get(key);
      if (!group) {
        const namespace = parseTrackNamespace(key);
        validateTrackNamespaceForSend(namespace);
        group = { namespace, audio: false, video: false, events: false };
        if (access) group.access = access;
        groups.set(key, group);
      }
      if (access && !allowsKind(access, direction, group.namespace, kind)) {
        throw new Error("The CAT does not allow this track and its catalog.");
      }
      group[kind] = true;
    } catch (error) {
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
