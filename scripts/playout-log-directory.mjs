/** 計測の保存先を、既存の既定ディレクトリから PLAYOUT_LOG_DIR で上書きできるようにする。 */
import { resolve } from "node:path";

export const DEFAULT_PLAYOUT_LOG_DIRECTORY = "investigation-logs/playout-quality-2026-10-28";

/**
 * 環境変数が未指定なら既存の保存先を使い、指定時は作業ディレクトリ基準で解決する。
 * 空文字は未指定として扱い、空のディレクトリへ保存しない。
 */
export function resolvePlayoutLogDirectory({
  env = process.env,
  cwd = process.cwd(),
  defaultDirectory = DEFAULT_PLAYOUT_LOG_DIRECTORY,
} = {}) {
  const configured = env.PLAYOUT_LOG_DIR;
  const directory =
    configured === undefined || configured.trim() === "" ? defaultDirectory : configured;
  return resolve(cwd, directory);
}
