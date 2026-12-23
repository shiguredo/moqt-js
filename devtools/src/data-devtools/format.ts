/**
 * 保存データの閲覧ページで使う表示用の整形
 *
 * 単位と桁を揃え、値が変わっても表示の位置が動かないようにする。
 */

const DATE_TIME_FORMATTER = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

const TIME_FORMATTER = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

const NUMBER_FORMATTER = new Intl.NumberFormat("en-US");

/** 日時を表示する */
export function formatDateTime(timestampMs: number): string {
  return DATE_TIME_FORMATTER.format(new Date(timestampMs));
}

/** 時刻だけを表示する */
export function formatTime(timestampMs: number): string {
  return TIME_FORMATTER.format(new Date(timestampMs));
}

/** 継続時間を読みやすい形にする */
export function formatDuration(startMs: number, endMs: number): string {
  const totalSeconds = Math.max(0, Math.round((endMs - startMs) / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `${hours}h ${remainingMinutes}m`;
}

/** バイト数を GiB まで読みやすくする */
export function formatByteCount(bytes: number | undefined): string {
  if (bytes === undefined) {
    return "Unknown";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
  }
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GiB`;
}

/** 件数を桁区切りで表示する */
export function formatCount(value: number): string {
  return NUMBER_FORMATTER.format(value);
}

/** 例外を画面に出せる短い文字列にする */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message === "" ? error.name : error.message;
  }
  return String(error);
}
