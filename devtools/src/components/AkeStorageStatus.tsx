import { akeRecorderState, type AkeRecorderState } from "../ake/recorder";

/** 保存状態の表示名 */
function statusLabel(state: AkeRecorderState): string {
  switch (state.status) {
    case "opening":
      return "Opening...";
    case "ready":
      // ストアは開いていても、接続が無い状態が続いてセッションを閉じた場合は保存していない
      return state.sessionOpen ? "Saving" : "Idle";
    case "error":
      return "Unavailable";
    default:
      return "Idle";
  }
}

/**
 * Ake へ保存している状態をデバッグパネルに出す
 *
 * 行数が増えるたびに更新されるため、このコンポーネントだけを signal に購読させる。
 * デバッグパネル本体を再描画させると、ログ一覧の描画コストが保存のたびに増える。
 */
export function AkeStorageStatus() {
  const state = akeRecorderState.value;
  const isError = state.status === "error";
  const hasError = state.error !== null;

  return (
    <div
      data-testid="ake-storage-status"
      class={`mx-3 mt-3 rounded-lg border px-3 py-2 text-xs ${
        isError || hasError
          ? "border-amber-200 bg-amber-50 text-amber-800"
          : "border-slate-200 bg-slate-50 text-slate-600"
      }`}
    >
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span class="font-medium">Ake: {statusLabel(state)}</span>
        <span class="tabular-nums">Stats: {state.statsRows}</span>
        <span class="tabular-nums">Logs: {state.logRows}</span>
        <span class="tabular-nums">Sessions: {state.sessionRows}</span>
        {state.droppedRows > 0 && (
          <span class="tabular-nums text-amber-800">Dropped: {state.droppedRows}</span>
        )}
      </div>
      {state.error !== null && <p class="mt-1 break-words text-amber-800">{state.error}</p>}
      <p class="mt-1 text-slate-500">
        Saving starts when a Publisher or Subscriber starts running.
      </p>
      <p class="mt-1 text-slate-500">
        Clear only clears the screen. Saved data remains in this browser.
      </p>
    </div>
  );
}
