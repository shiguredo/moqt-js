import { useState } from "preact/hooks";
import { shouldSendOnEnter } from "../utils/messageInput";

interface MessageComposerProps {
  /** event timeline トラックの publisher が active でないときは true */
  disabled: boolean;
  /** 送信するメッセージ (前後の空白を除いたもの) */
  onSend: (text: string) => void;
  /** event timeline に送ったメッセージの数 */
  sentCount: number;
}

/**
 * event timeline に送るチャットのメッセージの入力欄
 *
 * Enter キーでも送信できる。空のメッセージは送らない (data.text が空の entry を
 * 作らない)。配信を始めていない間は入力も送信も無効にする
 */
export function MessageComposer({ disabled, onSend, sentCount }: MessageComposerProps) {
  return (
    <div
      class="rounded-lg px-3 py-2 mb-4 border bg-amber-50 border-amber-200"
      data-testid="publisher-messages"
    >
      <h3 class="text-xs font-semibold uppercase tracking-wide mb-1 flex items-center gap-1.5 text-amber-700">
        <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="2"
            d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z"
          />
        </svg>
        Messages
      </h3>
      <MessageInput disabled={disabled} onSend={onSend} />
      <div class="mt-1 text-xs text-slate-500" data-testid="publisher-messages-sent">
        Sent: {sentCount}
      </div>
    </div>
  );
}

export function MessageInput({
  disabled,
  onSend,
  custom = false,
}: Omit<MessageComposerProps, "sentCount"> & { custom?: boolean }) {
  const [text, setText] = useState("");
  const trimmed = text.trim();
  const sendDisabled = disabled || trimmed.length === 0;

  const send = () => {
    if (sendDisabled) return;
    onSend(trimmed);
    setText("");
  };

  return (
    <div class="flex gap-2">
      <input
        type="text"
        value={text}
        onInput={(event) => setText(event.currentTarget.value)}
        onKeyDown={(event) => {
          // 日本語入力の変換確定の Enter では送信しない (shouldSendOnEnter)
          if (!shouldSendOnEnter(event)) {
            return;
          }
          event.preventDefault();
          send();
        }}
        disabled={disabled}
        placeholder={custom ? "Type a message" : "Message to send on the event timeline"}
        data-testid="publisher-message-input"
        class={`flex-1 min-w-0 bg-white border focus:outline-none focus:ring-1 disabled:text-slate-400 ${custom ? "px-3 py-2 text-sm border-slate-200 rounded-md focus:ring-blue-400 disabled:bg-slate-50" : "px-2 py-1 text-xs border-amber-200 rounded focus:ring-amber-400 disabled:bg-slate-100"}`}
      />
      <button
        type="button"
        onClick={send}
        disabled={sendDisabled}
        data-testid="publisher-message-send"
        class={`font-medium disabled:bg-slate-300 disabled:cursor-not-allowed text-white transition-colors ${custom ? "w-20 text-sm bg-blue-600 hover:bg-blue-700 rounded-md" : "w-16 py-1 text-xs bg-amber-500 hover:bg-amber-600 rounded"}`}
      >
        Send
      </button>
    </div>
  );
}
