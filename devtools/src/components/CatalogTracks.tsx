import type { CatalogTrack } from "moqt-js";
import { useId, useState } from "preact/hooks";
import type { CmsfCatalogTrack } from "../../../src/cmsf/index.ts";
import { formatFullTrackName } from "../../../src/fullTrackName.ts";
import { formatCatalogValue } from "../utils/catalogValue";

/**
 * Catalog パネルが表示する track
 *
 * LOC の MSF catalog と LOCMAF / CMAF の CMSF catalog では track の型が違うが、
 * 表示するキーと値は同じ形で扱える。
 */
type CatalogTrackLike = CatalogTrack | CmsfCatalogTrack;

/**
 * Track の Full Track Name を組み立てる (表示できないときは null)
 *
 * draft-ietf-moq-msf-02 §5.2.2: track object の `namespace` は省略可能で、省略時は
 * catalog track の namespace を継承する。指定されている場合は catalog の例と同じ
 * "/" 区切りとして Track Namespace のフィールドに分解する。Full Track Name の表記は
 * draft-ietf-moq-transport-23 §8.8 に従う
 */
function resolveTrackFullTrackName(
  track: CatalogTrackLike,
  catalogTrackNamespace: readonly string[],
): string | null {
  const trackNamespace =
    track.namespace === undefined
      ? catalogTrackNamespace
      : track.namespace.split("/").filter((field) => field.length > 0);
  try {
    return formatFullTrackName(trackNamespace, track.name);
  } catch {
    // 空の Track Namespace Field など §8.8 の表記にできない値では行に出さない
    return null;
  }
}

// パネルごとの色 (Publisher は緑、Subscriber は青)
const TONE_CLASSES = {
  green: {
    box: "bg-green-50 border-green-200",
    title: "text-green-700",
    card: "border-green-100",
  },
  blue: {
    box: "bg-blue-50 border-blue-200",
    title: "text-blue-700",
    card: "border-blue-100",
  },
} as const;

interface CatalogTracksProps {
  tracks: readonly CatalogTrackLike[];
  /**
   * catalog track の Track Namespace (接続設定の namespace)。
   * 各トラックの Full Track Name を組み立てるのに使う (§5.2.2 で track が
   * namespace を持つ場合はそちらを優先する)
   */
  trackNamespace: readonly string[];
  tone: keyof typeof TONE_CLASSES;
  testId: string;
}

/**
 * トラックを media / data のどちらへ並べるか
 *
 * draft-ietf-moq-msf-02 §5.2.4 (Table 5): `loc` は音声 / 映像などの
 * メディアを運ぶパッケージングで、`mediatimeline` / `eventtimeline` / `moqlog` /
 * `moqmetrics` はデータを運ぶ。CMSF の `cmaf` と `locmaf` もメディアを運ぶ。
 * Catalog パネルはこの 2 つを分けて並べる
 */
function resolveTrackGroup(track: CatalogTrackLike): "media" | "data" {
  return track.packaging === "loc" || track.packaging === "locmaf" || track.packaging === "cmaf"
    ? "media"
    : "data";
}

interface CatalogTrackRowProps {
  track: CatalogTrackLike;
  trackNamespace: readonly string[];
  cardClass: string;
}

/** トラック 1 件の行。1 行目に Full Track Name、2 行目以降に残りのキーと値 */
function CatalogTrackRow({ track, trackNamespace, cardClass }: CatalogTrackRowProps) {
  const fullTrackName = resolveTrackFullTrackName(track, trackNamespace);
  // Full Track Name を組み立てられないときは track name をそのまま出す
  // (name は Full Track Name に含まれるため、行から消えないようにする)
  const title = fullTrackName ?? track.name;
  return (
    <div class={`bg-white rounded px-2 py-1 border ${cardClass}`}>
      <div
        class="text-xs font-semibold text-slate-700 truncate"
        title={fullTrackName === null ? `name: ${track.name}` : `Full Track Name: ${fullTrackName}`}
      >
        {title}
      </div>
      <div class="flex flex-wrap gap-x-3 text-xs leading-4">
        {Object.entries(track)
          // name (§5.2.3) は 1 行目に出す
          .filter(([key]) => key !== "name")
          .map(([key, value]) => {
            const text = formatCatalogValue(key, value);
            return (
              <span key={key} class="max-w-full flex gap-1 min-w-0" title={`${key}: ${text}`}>
                <span class="text-slate-500 shrink-0">{key}</span>
                <span class="text-slate-700 truncate">{text}</span>
              </span>
            );
          })}
      </div>
    </div>
  );
}

interface CatalogTrackGroupProps {
  /** グループの見出し (Media / Data) */
  label: string;
  tracks: readonly CatalogTrackLike[];
  trackNamespace: readonly string[];
  cardClass: string;
}

/** グループの見出しとトラックの一覧。トラックが無いときは何も描かない */
function CatalogTrackGroup({ label, tracks, trackNamespace, cardClass }: CatalogTrackGroupProps) {
  if (tracks.length === 0) {
    return null;
  }
  return (
    <div>
      <div class="text-xs font-semibold text-slate-500 mb-0.5">
        {label} ({tracks.length})
      </div>
      <div class="space-y-1">
        {tracks.map((track, index) => (
          <CatalogTrackRow
            key={index}
            track={track}
            trackNamespace={trackNamespace}
            cardClass={cardClass}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * catalog の Track の一覧
 *
 * 既定で折りたたみ、見出しを押したときだけ中身を描く (catalog は接続の確認に使う
 * 補助の情報であり、常に開いていると画面が長くなる)。折りたたみ時は track name を
 * ` / ` 区切りで 1 行に出す (例: `audio / video / events`)。閉じている間は中身を
 * DOM に置かない。
 *
 * 開いたときは Track をメディア (`packaging: "loc"` / `"cmaf"` / `"locmaf"`) と
 * データ (それ以外) に分けて並べる (§5.2.4)。グループの見出しには件数を出す。Track ごとに、
 * 1 行目へ namespace を含む Full Track Name を出し (draft-ietf-moq-transport-23 §8.8)、2 行目以降へ
 * 残りのキーと値を 1 組ずつ横に詰めて並べる。幅が足りない分だけ折り返す。高さは
 * Track の数と中身に合わせ、欄の中でスクロールさせない (映像と音声の Track を
 * 一目で読める)。長い値 (initRef など) は 1 組の幅に収めて省き、全文はマウスを
 * 重ねると出る。catalog を受け取る前も欄を描き、値を「-」にする。
 *
 * track name 単体 (`name`) は 1 行目の Full Track Name に含まれるため出さない
 */
export function CatalogTracks({ tracks, trackNamespace, tone, testId }: CatalogTracksProps) {
  const classes = TONE_CLASSES[tone];
  const [open, setOpen] = useState(false);
  const contentId = useId();
  const mediaTracks = tracks.filter((track) => resolveTrackGroup(track) === "media");
  const dataTracks = tracks.filter((track) => resolveTrackGroup(track) === "data");
  // 折りたたみ時に出す最小表示。catalog にあるトラックの名前
  const trackLabels = tracks.map((track) => track.name);
  return (
    <div class={`rounded-lg mb-4 border ${classes.box}`} data-testid={testId}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen(!open)}
        data-testid={`${testId}-toggle`}
        class={`w-full flex items-center gap-1.5 px-3 py-2 text-xs font-semibold uppercase tracking-wide rounded-lg transition-colors hover:bg-white/50 ${classes.title}`}
      >
        <span aria-hidden="true">{open ? "\u25BE" : "\u25B8"}</span>
        <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="2"
            d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
          />
        </svg>
        <span class="shrink-0">Catalog</span>
        {/* 折りたたみ時も、どのトラックがあるかを track name で最小限に出す */}
        {!open && (
          <span
            class="min-w-0 flex-1 truncate text-left font-normal normal-case tracking-normal text-slate-500"
            data-testid={`${testId}-summary`}
            title={trackLabels.length === 0 ? undefined : trackLabels.join(" / ")}
          >
            {trackLabels.length === 0 ? "-" : trackLabels.join(" / ")}
          </span>
        )}
      </button>
      {open && (
        <div id={contentId} class="px-3 pb-2" data-testid={`${testId}-tracks`}>
          <div class="space-y-1.5">
            {tracks.length === 0 ? (
              <div class="text-xs text-slate-400">-</div>
            ) : (
              <>
                <CatalogTrackGroup
                  label="Media"
                  tracks={mediaTracks}
                  trackNamespace={trackNamespace}
                  cardClass={classes.card}
                />
                <CatalogTrackGroup
                  label="Data"
                  tracks={dataTracks}
                  trackNamespace={trackNamespace}
                  cardClass={classes.card}
                />
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
