import * as settings from "../signals/connectionSettings";
import { listPublisherClearKeyKeyIdOptions, normalizeClearKeyKeyId } from "../utils/clearKey";
import { ClearKeyFields } from "./ClearKeyFields";

/**
 * 接続設定の ClearKey 欄
 *
 * ClearKey の KID と content key の組は Publisher の LOCMAF 暗号化と Subscriber の
 * LOCMAF 復号の両方で使う。Publisher では暗号化に使う KID を明示的に選び、選んだ KID と
 * 鍵を CMAF Header の tenc.default_KID、catalog の contentProtections、per-sample 暗号化に
 * 使う。content key はメモリ上だけで保持し、ログ・エラー・共有 URL には載せない。
 * KID は CMSF catalog の defaultKID と CMAF Header の tenc.default_KID に載る公開情報である。
 * 仕様の根拠は draft-ietf-moq-cmsf-02 §5.2 / §5.4 と
 * draft-einarsson-moq-locmaf-02 §13 であり、改訂で変わる可能性がある。
 */
export function ClearKeySettings() {
  // Publisher の暗号化に選べる KID は、入力中の ClearKey の行のうち形式を満たすものだけに
  // する。選択中の KID が一時的に候補から消えても選択は解除しない。入力途中に無言で
  // 暗号化が解除されないよう、無効な状態のまま Publish を押した場合は接続前に失敗させる
  const publisherClearKeyOptions = listPublisherClearKeyKeyIdOptions(
    settings.clearKeyEntries.value,
  );
  const selectedPublisherClearKeyKid = settings.publisherClearKeyKid.value;
  const selectedPublisherClearKeyAvailable = publisherClearKeyOptions.some(
    (option) => option.keyId === settings.publisherClearKeyKid.value,
  );

  return (
    <section
      class="mt-6 rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-4"
      data-testid="clearkey-settings"
      aria-labelledby="clear-key-settings-heading"
    >
      <h3 id="clear-key-settings-heading" class="text-sm font-semibold text-slate-800 mb-4">
        ClearKey
      </h3>
      <div class="rounded-lg bg-white px-4 py-4">
        <ClearKeyFields
          entries={settings.clearKeyEntries.value}
          onChange={(entries) => {
            settings.clearKeyEntries.value = entries;
          }}
          onRemove={(removed, remaining) => {
            // 選択中の行を削除したときだけ Publisher KID の選択を解除する。
            // 同じ KID の行が残っていれば、その行を引き続き選択する
            const removedKeyId = normalizeClearKeyKeyId(removed.kid);
            if (removedKeyId === null || removedKeyId !== settings.publisherClearKeyKid.value) {
              return;
            }
            const stillPresent = remaining.some(
              (entry) => normalizeClearKeyKeyId(entry.kid) === removedKeyId,
            );
            if (!stillPresent) {
              settings.publisherClearKeyKid.value = "";
            }
          }}
          describedBy="clear-keys-help"
        />
        <p id="clear-keys-help" class="mt-2 text-xs text-slate-500">
          Optional. Each row is one KID and content key pair. KID is 32 hexadecimal digits or a
          UUID; Key is the 16-byte content key written as 32 hexadecimal digits. Content keys are
          kept in memory and are never logged, written to the shared URL, or copied to the settings
          snapshot. Subscriber: decrypts ClearKey-protected LOCMAF tracks using the KID from the
          CMSF catalog defaultKID or the CMAF Header tenc.default_KID; changes apply when the next
          Subscribe starts. Publisher: when a Publisher KID is selected below, encrypts LOCMAF
          tracks with that KID and its content key; the same KID is written to the catalog content
          protection and the CMAF Header tenc.default_KID.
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
              aria-describedby="publisher-clear-key-help"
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
              {selectedPublisherClearKeyKid !== "" && !selectedPublisherClearKeyAvailable && (
                <option value={selectedPublisherClearKeyKid} disabled>
                  Unavailable KID: {selectedPublisherClearKeyKid}
                </option>
              )}
            </select>
            {selectedPublisherClearKeyKid !== "" && !selectedPublisherClearKeyAvailable && (
              <p class="mt-1 text-xs text-amber-700" role="alert">
                The selected Publisher KID is unavailable. Publish will stop until the KID and key
                are valid or None is selected.
              </p>
            )}
            <p id="publisher-clear-key-help" class="mt-1 text-xs text-slate-500">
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
