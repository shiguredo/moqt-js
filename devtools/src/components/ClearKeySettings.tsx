import * as settings from "../signals/connectionSettings";
import { listPublisherClearKeyKeyIdOptions } from "../utils/clearKey";
import { ClearKeyFields } from "./ClearKeyFields";

/**
 * 接続設定の ClearKey 欄
 *
 * ClearKey の KID と content key の組は Publisher の LOCMAF 暗号化と Subscriber の
 * LOCMAF 復号の両方で使う。Publisher では暗号化に使う KID を明示的に選び、選んだ KID と
 * 鍵を CMAF Header の tenc.default_KID、catalog の contentProtections、per-sample 暗号化に
 * 使う。値はメモリ上だけで保持し、ログ・エラー・共有 URL には載せない。
 */
export function ClearKeySettings() {
  // Publisher の暗号化に選べる KID は、入力中の ClearKey の行のうち形式を満たすものだけに
  // する。行の編集中に選択が候補から消えた場合は、暗号化しない状態として扱う
  const publisherClearKeyOptions = listPublisherClearKeyKeyIdOptions(
    settings.clearKeyEntries.value,
  );
  const selectedPublisherClearKeyKid = publisherClearKeyOptions.some(
    (option) => option.keyId === settings.publisherClearKeyKid.value,
  )
    ? settings.publisherClearKeyKid.value
    : "";

  return (
    <section
      class="mt-6 rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-4"
      data-testid="clearkey-settings"
    >
      <h3 class="text-sm font-semibold text-slate-800 mb-4">ClearKey</h3>
      <div class="rounded-lg bg-white px-4 py-4">
        <ClearKeyFields
          entries={settings.clearKeyEntries.value}
          onChange={(entries) => {
            settings.clearKeyEntries.value = entries;
            // 選択していた Publisher の KID が候補から消えたら暗号化を解除する
            if (
              settings.publisherClearKeyKid.value !== "" &&
              !listPublisherClearKeyKeyIdOptions(entries).some(
                (option) => option.keyId === settings.publisherClearKeyKid.value,
              )
            ) {
              settings.publisherClearKeyKid.value = "";
            }
          }}
          describedBy="clear-keys-help"
        />
        <p id="clear-keys-help" class="mt-2 text-xs text-slate-500">
          Optional. Each row is one KID and content key pair. KID is the key ID used to encrypt the
          track: use the CMSF catalog defaultKID from the publisher or the CMAF header
          tenc.default_KID. Key is the 16-byte content key from the publisher or ClearKey license
          server. KID is 32 hexadecimal digits or a UUID; Key is 32 hexadecimal digits. Used to
          decrypt ClearKey-protected LOCMAF tracks for every subscriber and to encrypt LOCMAF tracks
          when a Publisher KID is selected. Keys are kept in memory and are never logged or written
          to the shared URL.
        </p>
        {settings.mode.value !== "subscriber" && settings.packaging.value === "locmaf" && (
          <div class="mt-4 max-w-sm">
            <label for="publisherClearKeyKid" class="block text-xs text-slate-500 mb-1">
              Publisher KID
            </label>
            <select
              id="publisherClearKeyKid"
              data-testid="publisher-clear-key-kid"
              value={selectedPublisherClearKeyKid}
              onChange={(event) => {
                settings.publisherClearKeyKid.value = event.currentTarget.value;
              }}
              class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white"
            >
              <option value="">None (unencrypted)</option>
              {publisherClearKeyOptions.map((option) => (
                <option key={option.keyId} value={option.keyId}>
                  {option.label}
                </option>
              ))}
            </select>
            <p class="mt-1 text-xs text-slate-500">
              LOCMAF tracks are encrypted with ClearKey (cenc) using the selected KID and its
              content key. The same KID is written to the catalog content protection and the CMAF
              Header tenc.default_KID. Applies when Publish starts.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
