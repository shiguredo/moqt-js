import { expect, type Page } from "@playwright/test";

/**
 * Ake のストアが OPFS と IndexedDB に存在するかを確かめる
 *
 * 確認に使う名前は実装 (devtools/src/ake/schema.ts) と同じ値である。実装が変わり、
 * 保存先の名前が変わったときにテストが気付けるよう、ここではリテラルで持つ。
 * 確認は読み取りだけで、ストアやディレクトリを作らない。
 */

/** OPFS に作る Ake のストアのディレクトリ名 */
const AKE_STORE_DIRECTORY = "moqt-devtools";

/** Ake がストアのディレクトリ名から作る Iceberg のカタログ名 */
const AKE_CATALOG_NAME = "ake-moqt-devtools";

/** Ake のストアの存在 */
export interface AkeStoragePresence {
  readonly directory: boolean;
  readonly database: boolean;
}

/**
 * Ake のストアが OPFS のディレクトリと IndexedDB のカタログを持つかを読む
 *
 * OPFS のディレクトリは create を付けずに取得し、無ければ false にする。
 * IndexedDB は indexedDB.databases() の一覧だけで確かめ、データベースを開かない。
 * どちらの確認も新しいストアを作らない。
 */
export async function readAkeStoragePresence(page: Page): Promise<AkeStoragePresence> {
  return page.evaluate(
    async ({ directory, catalogName }) => {
      let directoryPresent = false;
      try {
        const origin = await navigator.storage.getDirectory();
        await origin.getDirectoryHandle(directory);
        directoryPresent = true;
      } catch {
        directoryPresent = false;
      }
      let databasePresent = false;
      try {
        const databases = await indexedDB.databases();
        databasePresent = databases.some((database) => database.name === catalogName);
      } catch {
        databasePresent = false;
      }
      return { directory: directoryPresent, database: databasePresent };
    },
    { directory: AKE_STORE_DIRECTORY, catalogName: AKE_CATALOG_NAME },
  );
}

/** Ake のストアが作られていないことを確かめる */
export async function expectNoAkeStore(page: Page): Promise<void> {
  expect(
    await readAkeStoragePresence(page),
    "Ake のストアが作られていないこと (OPFS のディレクトリと IndexedDB のカタログの両方が無い)",
  ).toEqual({ directory: false, database: false });
}

/** Ake のストアが作られていることを確かめる */
export async function expectAkeStore(page: Page): Promise<void> {
  await expect
    .poll(() => readAkeStoragePresence(page), {
      message:
        "Ake のストアが作られること (OPFS のディレクトリと IndexedDB のカタログの両方がある)",
      timeout: 15_000,
    })
    .toEqual({ directory: true, database: true });
}
