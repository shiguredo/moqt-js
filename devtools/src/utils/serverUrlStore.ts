/**
 * 接続先 (MOQT URI) の候補プールと、その保存
 *
 * 接続先として登録した MOQT URI を、このオリジンの OPFS に JSON で残す。候補プールを
 * 使う設定 (`poolEnabled`) のときだけ、有効 (enabled) な候補から接続のたびに 1 つを
 * 選んで使う。プールを使わない設定では、接続設定の MOQT URI 欄の値が接続先になる。
 *
 * 保存形式は
 * `{ "poolEnabled": true, "urlEntries": [{ "url": "moqt://...", "enabled": true }] }`。
 * `poolEnabled` の無い (以前の版が書いた) ファイルは、プールを使わない設定として読む。
 * 以前の版が残した 1 行の MOQT URI ファイル (`server-url.txt`) は、読み込み時に
 * 候補 1 件として移行する。
 */

import { assertMsfConnectionSupported, parseMsfFragmentValue } from "../../../src/msf/fragment.ts";
import { resolveMsfAuthorizationToken } from "../../../src/msf/c4mAuthorization.ts";
import { validateTrackNamespaceForSend } from "../../../src/session/params.ts";
import { normalizeMoqtUri, type MoqtFragment } from "../../../src/moqtUri.ts";

/** 登録した接続先の候補 */
export interface ServerUrlEntry {
  /** 接続に使う MOQT URI (fragment を含む) */
  readonly url: string;
  /** 接続の候補として使うかどうか */
  readonly enabled: boolean;
}

/** 新しい候補を登録できるかどうかの判定結果 */
export type ServerUrlValidation =
  | { readonly kind: "ok"; readonly url: string }
  | { readonly kind: "error"; readonly message: string };

/**
 * MOQT URI が接続に使えるかを確かめる
 *
 * `connect()` が URL から決める検証のうち、MOQT URI だけで決まるもの (スキームと
 * fragment の形、msf fragment の解析、`connection=q` の拒否、C4M トークンの Base64 復号、
 * msf fragment の Track Namespace の送信検証) を、接続時と同じライブラリの関数で
 * 確かめる。ここを通らない URI は、ランダムに選ばれても必ず接続に失敗するため、登録や
 * 保存の時点で受け付けない。接続先の検証規則を devtools 側へ写すと、ライブラリの規則と
 * ずれる。
 *
 * @param input - 確かめる MOQT URI (前後の空白は捨てる)
 * @returns 接続に使えるときは null、使えないときは英語の理由
 */
export function validateConnectableServerUrl(input: string): string | null {
  const url = input.trim();
  if (url === "") {
    return "MOQT URI must not be empty";
  }
  let normalized: ReturnType<typeof normalizeMoqtUri>;
  try {
    normalized = normalizeMoqtUri(url);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  try {
    // msf fragment の解析と connection=q の拒否 (draft-ietf-moq-msf-02 §11.1.1)
    assertMsfConnectionSupported(normalized.fragment);
    // C4M トークンの Base64 復号 (draft-ietf-moq-msf-02 §11.1.1 / §11.5.3)
    resolveMsfAuthorizationToken(normalized.fragment);
    // msf fragment の namespace は接続時に validateTrackNamespaceForSend で検証される。
    // 予約 namespace などを登録させない (ランダムに選ばれるたびに接続が失敗するため)
    if (normalized.fragment?.type === "msf") {
      const msf = parseMsfFragmentValue(normalized.fragment.value);
      validateTrackNamespaceForSend(msf.trackNamespace);
    }
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return null;
}

/**
 * 入力した MOQT URI を新しい候補として登録できるか確かめる
 *
 * 前後の空白は捨てる。接続に使えるかは `validateConnectableServerUrl` に確かめさせる
 * (登録した候補は接続のたびにランダムに選ばれるため、接続で必ず失敗する URI を
 * 登録させない)。登録済みの URI と同じ文字列は重複として拒否する。
 *
 * @param entries - 登録済みの候補一覧
 * @param input - 登録したい MOQT URI (画面の入力値)
 * @returns 登録できるときは `{ kind: "ok", url }`、できないときは英語の理由
 */
export function validateNewServerUrl(
  entries: readonly ServerUrlEntry[],
  input: string,
): ServerUrlValidation {
  const url = input.trim();
  const problem = validateConnectableServerUrl(url);
  if (problem !== null) {
    return { kind: "error", message: problem };
  }
  if (entries.some((entry) => entry.url === url)) {
    return { kind: "error", message: `this MOQT URI is already registered: ${url}` };
  }
  return { kind: "ok", url };
}

/**
 * 候補を 1 件追加する
 *
 * 追加した候補は接続に使う (enabled: true) 状態にする。登録順に並べ、同じ URI を
 * 2 つ登録しないことは `validateNewServerUrl` が確かめる。
 */
export function addServerUrlEntry(
  entries: readonly ServerUrlEntry[],
  url: string,
): ServerUrlEntry[] {
  return [...entries, { url, enabled: true }];
}

/** 指定した位置の候補を取り除く (位置が範囲外なら何もしない) */
export function removeServerUrlEntry(
  entries: readonly ServerUrlEntry[],
  index: number,
): ServerUrlEntry[] {
  return entries.filter((_, entryIndex) => entryIndex !== index);
}

/**
 * 指定した位置の候補の有効・無効を設定する (位置が範囲外なら何もしない)
 *
 * 無効にしても一覧には残す。接続の候補から外すだけで、登録そのものは消さない。
 */
export function setServerUrlEntryEnabled(
  entries: readonly ServerUrlEntry[],
  index: number,
  enabled: boolean,
): ServerUrlEntry[] {
  return entries.map((entry, entryIndex) =>
    entryIndex === index ? { url: entry.url, enabled } : entry,
  );
}

/** 接続に使う候補 (enabled なもの) の MOQT URI を登録順に返す */
export function enabledServerUrlUrls(entries: readonly ServerUrlEntry[]): string[] {
  return entries.filter((entry) => entry.enabled).map((entry) => entry.url);
}

/**
 * 有効な候補から 1 つを選ぶ
 *
 * `randomInt` は 0 以上 2^32 未満の整数 (`crypto.getRandomValues` が返す 32 bit)。
 * 剰余の偏りは接続先の選択では問題にしない。候補が無いときは null を返す。
 */
export function pickServerUrlCandidate(urls: readonly string[], randomInt: number): string | null {
  if (urls.length === 0) {
    return null;
  }
  const index = Math.abs(Math.trunc(randomInt)) % urls.length;
  return urls[index] ?? null;
}

/**
 * 候補の URI fragment を 1 つの値にまとめられるかどうか
 *
 * - `none`: 候補が無い、またはどの候補も fragment を持たない
 * - `same`: すべての候補が同じ fragment を持つ (すべての接続で同じ fragment が使われる)
 * - `mixed`: fragment を持つ候補と持たない候補が混ざる、または fragment が候補ごとに異なる
 */
export type ServerUrlFragmentSummary =
  | { readonly kind: "none" }
  | { readonly kind: "same"; readonly fragment: MoqtFragment }
  | { readonly kind: "mixed" };

/** MOQT URI の fragment を取り出す (読めない URL は fragment 無しとして扱う) */
function fragmentOf(url: string): MoqtFragment | null {
  try {
    return normalizeMoqtUri(url).fragment;
  } catch {
    return null;
  }
}

/** 2 つの fragment が同じかどうか (type と value の完全一致) */
function isSameFragment(left: MoqtFragment | null, right: MoqtFragment | null): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return left.type === right.type && left.value === right.value;
}

/**
 * 候補の URI fragment をまとめる
 *
 * 接続設定の URI Fragment 欄と Track Namespace の固定は、ページ内のすべての接続が
 * 同じ fragment を使う場合にだけ 1 つの値に決められる。候補を使うページでは接続の
 * たびに候補を選ぶため、fragment が揃っていなければ page の設定としては決めない
 * (`mixed`)。候補が無い場合と、どの候補も fragment を持たない場合は `none` にする。
 *
 * @param urls 有効な候補の MOQT URI (登録順)
 * @returns 1 つの値にまとめられる場合は `same`、まとめられない場合は `mixed` / `none`
 */
export function summarizeServerUrlFragments(urls: readonly string[]): ServerUrlFragmentSummary {
  let common: MoqtFragment | null | undefined;
  for (const url of urls) {
    const fragment = fragmentOf(url);
    if (common === undefined) {
      common = fragment;
      continue;
    }
    if (!isSameFragment(common, fragment)) {
      return { kind: "mixed" };
    }
  }
  if (common === undefined || common === null) {
    return { kind: "none" };
  }
  return { kind: "same", fragment: common };
}

/** 保存した候補プールの内容 */
export interface StoredServerUrlPool {
  /** 接続先を候補プールから選ぶかどうか (保存形式に無い場合は false) */
  readonly poolEnabled: boolean;
  /** 登録した候補 (登録順) */
  readonly entries: readonly ServerUrlEntry[];
}

/** 保存した JSON を候補プールにする */
export function parseServerUrlPool(text: string): StoredServerUrlPool {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { poolEnabled: false, entries: [] };
  }
  if (typeof parsed !== "object" || parsed === null || !("urlEntries" in parsed)) {
    return { poolEnabled: false, entries: [] };
  }
  const urlEntries: unknown = parsed.urlEntries;
  if (!Array.isArray(urlEntries) || !urlEntries.every((entry) => isServerUrlEntry(entry))) {
    return { poolEnabled: false, entries: [] };
  }
  // poolEnabled の無い (以前の版が書いた) ファイルは、プールを使わない設定として読む
  const poolEnabled = "poolEnabled" in parsed && parsed.poolEnabled === true;
  const entries: ServerUrlEntry[] = [];
  const seen = new Set<string>();
  for (const entry of urlEntries) {
    const url = entry.url.trim();
    if (seen.has(url) || validateConnectableServerUrl(url) !== null) {
      continue;
    }
    seen.add(url);
    entries.push({ url, enabled: entry.enabled });
  }
  return { poolEnabled, entries };
}

/** 保存した JSON を候補一覧にする */
export function parseServerUrlEntries(text: string): ServerUrlEntry[] {
  return [...parseServerUrlPool(text).entries];
}

/** 候補プールを保存する JSON にする */
export function formatServerUrlPool(pool: StoredServerUrlPool): string {
  return JSON.stringify({
    poolEnabled: pool.poolEnabled,
    urlEntries: pool.entries.map((entry) => ({ url: entry.url, enabled: entry.enabled })),
  });
}

/** 候補一覧を保存する JSON にする (プールを使わない設定として書く) */
export function formatServerUrlEntries(entries: readonly ServerUrlEntry[]): string {
  return formatServerUrlPool({ poolEnabled: false, entries });
}

/** 候補の構造 ({ url: string, enabled: boolean }) を実行時に検証する型ガード */
function isServerUrlEntry(value: unknown): value is ServerUrlEntry {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate: { url?: unknown; enabled?: unknown } = value;
  return (
    typeof candidate.url === "string" &&
    candidate.url !== "" &&
    typeof candidate.enabled === "boolean"
  );
}

/**
 * 旧形式 (`server-url.txt`) の内容を候補 1 件にする
 *
 * 旧形式は 1 行の MOQT URI だけを覚えていた。空白だけ、改行を含む内容、接続に使えない
 * MOQT URI は、覚えていないものとして null を返す。
 */
export function legacyServerUrlEntry(raw: string): ServerUrlEntry | null {
  const text = raw.trim();
  if (text === "" || text.includes("\n") || text.includes("\r")) {
    return null;
  }
  if (validateConnectableServerUrl(text) !== null) {
    return null;
  }
  return { url: text, enabled: true };
}

/**
 * URL クエリ `urlCandidates` の値 (JSON の文字列配列) を候補一覧にする
 *
 * Copy URL が載せる形式。配列の要素は接続に使う MOQT URI で、すべて有効な候補として
 * 扱う。読めない値、接続に使えない要素、空文字を含む値のときは null を返し、呼び出し側は
 * 候補を変えない。同じ URI が並んでいるときは 1 つにまとめる。
 */
export function parseServerUrlCandidatesParam(raw: string): ServerUrlEntry[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) {
    return null;
  }
  const urls: string[] = [];
  for (const value of parsed) {
    if (typeof value !== "string") {
      return null;
    }
    const url = value.trim();
    if (validateConnectableServerUrl(url) !== null) {
      return null;
    }
    urls.push(url);
  }
  return [...new Set(urls)].map((url) => ({ url, enabled: true }));
}

/**
 * 有効な候補を Copy URL が載せる JSON の文字列配列にする
 *
 * 有効な候補が無いときは null (クエリに載せない)。
 */
export function formatServerUrlCandidatesParam(entries: readonly ServerUrlEntry[]): string | null {
  const urls = enabledServerUrlUrls(entries);
  if (urls.length === 0) {
    return null;
  }
  return JSON.stringify(urls);
}

/** 候補一覧を保存する OPFS のファイル名 */
const SERVER_URLS_FILE = "server-urls.json";
/** 以前の版が 1 行の MOQT URI を保存していた OPFS のファイル名 (移行元) */
const LEGACY_SERVER_URL_FILE = "server-url.txt";

async function privateDirectory(): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (typeof navigator === "undefined" || navigator.storage?.getDirectory === undefined) {
      return null;
    }
    return await navigator.storage.getDirectory();
  } catch {
    return null;
  }
}

/** OPFS のファイルを読む。ファイルが無い / 読めないときは null */
async function readTextFile(
  directory: FileSystemDirectoryHandle,
  fileName: string,
): Promise<string | null> {
  try {
    const handle = await directory.getFileHandle(fileName);
    const file = await handle.getFile();
    return await file.text();
  } catch {
    return null;
  }
}

/** OPFS のファイルを消す (移行時など、消せなくても処理を続けるときに使う) */
async function removeFileIfExists(
  directory: FileSystemDirectoryHandle,
  fileName: string,
): Promise<void> {
  await removeFile(directory, fileName);
}

/** ファイルが無いことを表すエラーかどうか (無いことは削除の失敗ではない) */
function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "NotFoundError"
  );
}

/**
 * OPFS のファイルを消す
 *
 * ファイルが無い (NotFoundError) ときは成功として扱う。それ以外の失敗 (権限、I/O など) は
 * 消せていないため false を返し、呼び出し側が保存の失敗として表示できるようにする。
 */
async function removeFile(
  directory: FileSystemDirectoryHandle,
  fileName: string,
): Promise<boolean> {
  try {
    await directory.removeEntry(fileName);
    return true;
  } catch (error) {
    return isNotFoundError(error);
  }
}

/** 候補プールを OPFS に書く (移行時など、直列化を通さずに 1 回だけ書くときに使う) */
async function writeServerUrlPool(
  directory: FileSystemDirectoryHandle,
  pool: StoredServerUrlPool,
): Promise<void> {
  const handle = await directory.getFileHandle(SERVER_URLS_FILE, { create: true });
  const writable = await handle.createWritable();
  await writable.write(formatServerUrlPool(pool));
  await writable.close();
}

/**
 * OPFS に保存した候補プールを読む
 *
 * 保存したファイルが無く、以前の版の `server-url.txt` が残っているときは、その内容を
 * 有効な候補 1 件として移行する (次回から新しい形式を読む)。移行した候補は登録だけを
 * 行い、プールは使わない (以前の版の移行は接続先を決定していたため、そのまま使う)。
 * このオリジンだけから読める。localStorage は使わない。
 */
export async function readServerUrlPool(): Promise<StoredServerUrlPool> {
  const directory = await privateDirectory();
  if (directory === null) {
    return { poolEnabled: false, entries: [] };
  }
  const stored = await readTextFile(directory, SERVER_URLS_FILE);
  if (stored !== null) {
    return parseServerUrlPool(stored);
  }
  const legacy = await readTextFile(directory, LEGACY_SERVER_URL_FILE);
  if (legacy === null) {
    return { poolEnabled: false, entries: [] };
  }
  const entry = legacyServerUrlEntry(legacy);
  if (entry === null) {
    return { poolEnabled: false, entries: [] };
  }
  const pool: StoredServerUrlPool = { poolEnabled: true, entries: [entry] };
  try {
    // 移行できてもできなくても、この page では候補を使える
    await writeServerUrlPool(directory, pool);
    await removeFileIfExists(directory, LEGACY_SERVER_URL_FILE);
  } catch {
    // 移行できなかった場合は次回も旧形式を読む
  }
  return pool;
}

/** OPFS に保存した候補一覧を読む (プールを使う設定は読まない) */
export async function readServerUrlEntries(): Promise<ServerUrlEntry[]> {
  const pool = await readServerUrlPool();
  return [...pool.entries];
}

/** OPFS への書き込みを直列化する Promise チェーン */
let pendingServerUrlWrite: Promise<void> = Promise.resolve();

/**
 * 候補プールを OPFS に書く
 *
 * 候補が空でプールも使わないなら、ファイルごと消す (保存する内容が無いため)。候補が空でも
 * プールを使うなら、プールを使う設定だけを残す (再読み込み後に設定が戻るようにする)。
 */
async function writeServerUrlPoolToOpfs(pool: StoredServerUrlPool): Promise<boolean> {
  try {
    const directory = await privateDirectory();
    if (directory === null) {
      return false;
    }
    if (pool.entries.length === 0 && !pool.poolEnabled) {
      const removedCurrent = await removeFile(directory, SERVER_URLS_FILE);
      // 移行前の古いファイルが残っていても、消した候補が次回よみがえないようにする
      const removedLegacy = await removeFile(directory, LEGACY_SERVER_URL_FILE);
      return removedCurrent && removedLegacy;
    }
    await writeServerUrlPool(directory, pool);
    return true;
  } catch {
    return false;
  }
}

/**
 * 候補プール (候補一覧とプールを使う設定) を OPFS に保存する
 *
 * モーダルの操作は連続して起きるため、書き込みを 1 本の Promise チェーンで直列化する。
 * 並行して書くと完了順が入れ替わり、古い一覧が最後に残ることがある (Remove all の
 * 削除が直後の Add の書き込みを追い越すなど)。
 *
 * 空の一覧はファイルごと消す。書けなくても画面の候補はそのまま使える (次に開いたときは
 * 保存前の一覧に戻る)。呼び出し側が保存できなかったことを表示できるよう、成否を返す。
 */
export function persistServerUrlPool(pool: StoredServerUrlPool): Promise<boolean> {
  const snapshot: StoredServerUrlPool = {
    poolEnabled: pool.poolEnabled,
    entries: pool.entries.map((entry) => ({ url: entry.url, enabled: entry.enabled })),
  };
  const result = pendingServerUrlWrite.then(() => writeServerUrlPoolToOpfs(snapshot));
  // 失敗してもチェーンを止めない (次の保存は試す)
  pendingServerUrlWrite = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}
