import { useState } from "preact/hooks";
import { customTrackSelection } from "../signals/connectionSettings";
import {
  TRACK_KINDS,
  TRACK_LABELS,
  selectCustomTracks,
  type CustomTracks,
  type TrackRow,
} from "../utils/customTracks";

// 同じ種類と方向の印を、選択表とセッションのカードの両方で使う。
const icons = {
  selection:
    "M2 5h5m4 0h11M2 12h11m4 0h5M2 19h5m4 0h11M7 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0m6 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0m-6 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
  session: "M3 7h18l-5-5M21 17H3l5 5M21 7l-5 5M3 17l5-5",
  publish: "M12 15V3m-5 5 5-5 5 5M3 15v5a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-5",
  subscribe: "M12 3v12m-5-5 5 5 5-5M3 15v5a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-5",
  audio: "M2 10v4m4-8v12m4-15v18m4-13v8m4-11v14m4-9v4",
  video: "M2 7q0-2 2-2h10q2 0 2 2v10q0 2-2 2H4q-2 0-2-2ZM16 10l6-4v12l-6-4",
  events: "M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9l-6 4v-4q-1 0-1-2V6q0-2 2-2ZM8 9h8m-8 4h5",
  relay: "M4 4h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V6q0-2 2-2M12 18v3m-4 0h8",
  preview: "M1 12Q12-6 23 12 12 30 1 12ZM9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0",
  speaker: "M3 9h4l5-5v16l-5-5H3ZM16 8q4 4 0 8m3-11q6 7 0 14",
};

export function TrackIcon({ name, size = 18 }: { name: keyof typeof icons; size?: number }) {
  return (
    <svg
      class="shrink-0"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d={icons[name]} />
    </svg>
  );
}

interface NamespaceListProps {
  label: string;
  disabled: boolean;
  fixed: string | null;
  names: string[];
  onChange: (names: string[]) => void;
}

// 入力のたびにフォーカスを奪わず、欄を追加したときだけフォーカスする。
function focusNamespace(input: HTMLInputElement | null): void {
  input?.focus();
}

/** 最後の欄は入力中から設定へ反映し、Enter を押さず Start や Copy URL を押しても使えるようにする。 */
function NamespaceList({ label, disabled, fixed, names, onChange }: NamespaceListProps) {
  const [editing, setEditing] = useState<number | null>(null);
  const editable = !disabled && fixed === null;
  const index = editable ? editing : null;
  const tags = fixed === null ? names.slice(0, index ?? names.length) : [fixed || "(empty)"];
  const commit = (value: string) => {
    setEditing(null);
    onChange(value ? [...new Set([...tags, value])] : tags);
  };
  return (
    <div
      class={`flex min-h-[38px] flex-1 min-w-0 items-center flex-wrap gap-1.5 rounded-lg border p-1.5 text-[13px] focus-within:ring-2 focus-within:ring-blue-400 ${editable ? "border-slate-300 bg-white" : "border-slate-200 bg-slate-50"}`}
    >
      {tags.map((name, i) => (
        <span
          key={name}
          class="inline-flex max-w-full items-center gap-2 rounded border border-blue-200 bg-blue-50 px-2 py-px font-mono text-blue-700"
        >
          <span class="truncate" title={name}>
            {name}
          </span>
          {editable && (
            <button
              type="button"
              aria-label={`Remove ${name} from ${label}`}
              class="text-blue-500 hover:text-blue-900"
              onClick={() => onChange(names.filter((_, j) => i !== j))}
            >
              ×
            </button>
          )}
        </span>
      ))}
      {index === null ? (
        fixed === null && (
          <button
            type="button"
            disabled={disabled}
            aria-label={`Add namespace for ${label}`}
            onClick={() => setEditing(names.length)}
            class="ml-auto px-1 text-blue-600 hover:underline disabled:text-slate-400"
          >
            + Add namespace
          </button>
        )
      ) : (
        <input
          ref={focusNamespace}
          type="text"
          aria-label={`${label} namespace`}
          placeholder="Track namespace"
          spellcheck={false}
          class="flex-1 min-w-24 w-24 px-1 font-mono outline-none"
          value={names[index] ?? ""}
          onInput={(e) => onChange([...tags, e.currentTarget.value])}
          onBlur={(e) => commit(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.isComposing) return;
            if (e.key === "Escape") e.currentTarget.value = "";
            if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
          }}
        />
      )}
    </div>
  );
}

interface SelectionProps {
  disabled: boolean;
  onChange: (tracks: CustomTracks) => void;
}

export function CustomTrackSelection({ disabled, onChange }: SelectionProps) {
  const { tracks, allowed, fixedNamespace, pending, access } = customTrackSelection.value;
  const selectable = TRACK_KINDS.some((kind) => allowed[kind].publish || allowed[kind].subscribe);
  const cell = "flex min-w-0 items-center gap-3.5 px-4 py-2.5";
  const grid = "grid grid-cols-[17%_34%_minmax(0,1fr)] divide-x divide-slate-200";
  return (
    <section class="mb-[18px] rounded-xl bg-white shadow-sm p-5" data-testid="custom-tracks">
      <div class="mb-4 flex flex-wrap gap-2 justify-between items-center">
        <h2 class="flex items-center gap-2 text-lg font-semibold text-slate-700">
          <TrackIcon name="selection" size={20} />
          Track Selection
        </h2>
        <div class="flex items-center gap-3 text-[13px] text-blue-600">
          <button
            type="button"
            class="hover:underline disabled:text-slate-400"
            disabled={disabled || !selectable}
            onClick={() => onChange(allowed)}
          >
            Select all
          </button>
          <span class="border-l border-slate-200 h-3.5" />
          <button
            type="button"
            class="hover:underline disabled:text-slate-400"
            disabled={disabled}
            onClick={() => onChange(selectCustomTracks(tracks, false))}
          >
            Clear all
          </button>
        </div>
      </div>
      {pending && (
        <p class="mb-3 text-sm text-slate-600">
          Choose a relay or use Setup to check its CAT permissions.
        </p>
      )}
      {access && (
        <p class="mb-3 text-sm text-slate-600">
          {access.claim.scopes.length === 0
            ? "The CAT has no readable MOQT permissions. Check the MOQT URI."
            : "The CAT must allow both the track and its catalog in each direction. Set custom names in Track options."}
        </p>
      )}
      <div class="overflow-x-auto rounded-lg border border-slate-200">
        <div class="min-w-[680px] divide-y divide-slate-200">
          <div class={`${grid} text-sm font-semibold text-slate-600 bg-slate-50`}>
            <div class={cell}>Track type</div>
            {(["publish", "subscribe"] as const).map((direction) => (
              <div key={direction} class={cell}>
                <span
                  class={`flex items-center gap-2 ${direction === "publish" ? "text-green-700" : "text-blue-600"}`}
                >
                  <TrackIcon name={direction} size={16} />
                  {direction === "publish" ? "Publish" : "Subscribe"}
                </span>
                <span class="border-l border-slate-300 pl-3 text-[13px] font-normal text-slate-500">
                  {direction === "publish" ? "Track Namespace" : "Track Namespaces"}
                </span>
              </div>
            ))}
          </div>
          {TRACK_KINDS.map((kind) => {
            const row = tracks[kind];
            const label = TRACK_LABELS[kind];
            const update = (change: Partial<TrackRow>) =>
              onChange({ ...tracks, [kind]: { ...row, ...change } });
            return (
              <div key={kind} class={grid}>
                <div class={`${cell} text-slate-800`}>
                  <span class="text-slate-500">
                    <TrackIcon name={kind} />
                  </span>
                  {label}
                </div>
                <div class={cell}>
                  <input
                    type="checkbox"
                    class="size-5 shrink-0 accent-green-600 disabled:cursor-not-allowed disabled:opacity-50"
                    aria-label={`Publish ${label}`}
                    checked={row.publish}
                    disabled={disabled || !allowed[kind].publish}
                    onChange={(e) => update({ publish: e.currentTarget.checked })}
                  />
                  <input
                    type="text"
                    spellcheck={false}
                    aria-label={`Publish ${label} namespace`}
                    placeholder="Track namespace"
                    disabled={disabled || !row.publish || fixedNamespace !== null}
                    class="min-w-0 w-full px-3 py-2 font-mono text-sm rounded-lg border border-slate-300 placeholder:font-sans placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:bg-slate-50 disabled:border-slate-200"
                    value={
                      fixedNamespace === "" ? "(empty)" : (fixedNamespace ?? row.publishNamespace)
                    }
                    onInput={(e) => update({ publishNamespace: e.currentTarget.value })}
                  />
                </div>
                <div class={cell}>
                  <input
                    type="checkbox"
                    class="size-5 shrink-0 accent-blue-600 disabled:cursor-not-allowed disabled:opacity-50"
                    aria-label={`Subscribe ${label}`}
                    checked={row.subscribe}
                    disabled={disabled || !allowed[kind].subscribe}
                    onChange={(e) => update({ subscribe: e.currentTarget.checked })}
                  />
                  <NamespaceList
                    label={`Subscribe ${label}`}
                    names={row.subscribeNamespaces}
                    fixed={fixedNamespace}
                    disabled={disabled || !row.subscribe}
                    onChange={(names) => update({ subscribeNamespaces: names })}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
