import {
  applySampleClearKeyEntry,
  EMPTY_CLEAR_KEY_ENTRY,
  type ClearKeyEntry,
} from "../utils/clearKey";

interface ClearKeyFieldsProps {
  /** 画面の行 (KID と content key の組の一覧) */
  entries: readonly ClearKeyEntry[];
  /** 行の追加・削除・編集で新しい一覧を受け取る */
  onChange: (entries: readonly ClearKeyEntry[]) => void;
  /**
   * 行の削除を通知する
   *
   * 入力途中の編集と削除を区別するために使う。呼び出し側は選択中の Publisher KID が
   * 残りの行に無いときだけ選択を解除する。
   */
  onRemove?: (remaining: readonly ClearKeyEntry[]) => void;
  /** サンプル値を入れたときの通知。Publisher KID の選択など、呼び出し側の後処理に使う */
  onUseSample?: (entries: readonly ClearKeyEntry[]) => void;
  /** 説明文の id。入力欄の aria-describedby に付ける */
  describedBy?: string;
  /** 接続中などで入力を無効にする */
  disabled?: boolean;
}

const INPUT_CLASS =
  "w-full px-3 py-2 font-mono text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 disabled:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed";

// 行は KID、Key、Remove を横に並べる。幅が足りない場合は折り返し、KID と Key の
// 入力欄が UUID を表示できる幅より狭くならないようにする
const ROW_CLASS = "flex flex-wrap items-end gap-2";

const BUTTON_CLASS =
  "h-9 px-3 text-sm rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 disabled:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed";

/**
 * ClearKey の KID と content key を 1 行ずつ入力する欄
 *
 * moqt-devtools の Connection Settings と Shaka Player の接続フォームで共有する。
 * 複数の KID に対応するため、行の追加と削除ができる。鍵は画面の状態にだけ保持し、
 * ログやエラーには含めない。
 */
export function ClearKeyFields({
  entries,
  onChange,
  onRemove,
  onUseSample,
  describedBy,
  disabled = false,
}: ClearKeyFieldsProps) {
  const updateEntry = (index: number, field: "kid" | "key", value: string): void => {
    onChange(
      entries.map((entry, currentIndex) =>
        currentIndex === index ? { ...entry, [field]: value } : entry,
      ),
    );
  };

  return (
    <div class="space-y-2" data-testid="clear-keys">
      {entries.map((entry, index) => (
        <div class={ROW_CLASS} key={index}>
          <label class="block min-w-[min(100%,21rem)] flex-1">
            <span class="block text-xs text-slate-500 mb-1">KID</span>
            <input
              type="text"
              data-testid={`clear-key-kid-${index}`}
              aria-label={`KID ${index + 1}`}
              aria-describedby={describedBy}
              class={INPUT_CLASS}
              value={entry.kid}
              placeholder="01234567-89ab-cdef-0123-456789abcdef"
              autocomplete="off"
              spellcheck={false}
              disabled={disabled}
              onInput={(event) => updateEntry(index, "kid", event.currentTarget.value)}
            />
          </label>
          <label class="block min-w-[min(100%,21rem)] flex-1">
            <span class="block text-xs text-slate-500 mb-1">Key</span>
            <input
              type="text"
              data-testid={`clear-key-key-${index}`}
              aria-label={`Key ${index + 1}`}
              aria-describedby={describedBy}
              class={INPUT_CLASS}
              value={entry.key}
              placeholder="00112233445566778899aabbccddeeff"
              autocomplete="off"
              spellcheck={false}
              disabled={disabled}
              onInput={(event) => updateEntry(index, "key", event.currentTarget.value)}
            />
          </label>
          <button
            type="button"
            data-testid={`clear-key-remove-${index}`}
            aria-label={`Remove ClearKey key ${index + 1}`}
            disabled={disabled}
            onClick={() => {
              const remaining = entries.filter((_, currentIndex) => currentIndex !== index);
              onChange(remaining);
              onRemove?.(remaining);
            }}
            class={BUTTON_CLASS}
          >
            Remove
          </button>
        </div>
      ))}
      {entries.length === 0 && <p class="text-xs text-slate-500">No ClearKey keys.</p>}
      <div class="flex flex-wrap gap-2">
        <button
          type="button"
          data-testid="clear-key-add"
          disabled={disabled}
          onClick={() => onChange([...entries, EMPTY_CLEAR_KEY_ENTRY])}
          class={BUTTON_CLASS}
        >
          Add key
        </button>
        <button
          type="button"
          data-testid="clear-key-use-sample"
          title="Fill a testing KID and content key"
          disabled={disabled}
          onClick={() => {
            const nextEntries = applySampleClearKeyEntry(entries);
            onChange(nextEntries);
            onUseSample?.(nextEntries);
          }}
          class={BUTTON_CLASS}
        >
          Use sample
        </button>
      </div>
      <p class="text-xs text-slate-500">Sample values are for testing only.</p>
    </div>
  );
}
