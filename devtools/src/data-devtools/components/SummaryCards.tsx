import { formatByteCount, formatCount } from "../format";

/** サマリーカード 1 枚分 */
interface SummaryItem {
  readonly label: string;
  readonly value: string;
  readonly hint: string;
}

/** 保存データ全体のサマリーカード */
export function SummaryCards(props: {
  readonly sessionCount: number;
  readonly statsRows: number;
  readonly logRows: number;
  readonly usageBytes: number | undefined;
}) {
  const items: readonly SummaryItem[] = [
    {
      label: "Sessions",
      value: formatCount(props.sessionCount),
      hint: "Page loads with saved activity",
    },
    {
      label: "Statistics",
      value: formatCount(props.statsRows),
      hint: "One-second snapshots",
    },
    {
      label: "Debug logs",
      value: formatCount(props.logRows),
      hint: "Messages captured by addLog",
    },
    {
      label: "Storage used",
      value: formatByteCount(props.usageBytes),
      hint: "Browser origin usage",
    },
  ];

  return (
    <div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {items.map((item) => (
        <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm" key={item.label}>
          <p class="text-xs font-medium uppercase tracking-wide text-slate-500">{item.label}</p>
          <p class="mt-1 text-2xl font-semibold tabular-nums text-slate-800">{item.value}</p>
          <p class="mt-1 text-xs text-slate-500">{item.hint}</p>
        </div>
      ))}
    </div>
  );
}
