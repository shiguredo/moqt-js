import * as settings from "../signals/connectionSettings";
import {
  isPublisherClearKeyKidPresent,
  listPublisherClearKeyKeyIdOptions,
  parseClearKeyEntries,
  SAMPLE_CLEAR_KEY_KID_HEX,
} from "../utils/clearKey";
import { ClearKeyFields } from "./ClearKeyFields";

/**
 * 接続設定の ClearKey 欄
 *
 * ClearKey の KID と content key の組は Publisher の LOCMAF 暗号化と Subscriber の
 * LOCMAF 復号の両方で使う。Publisher では暗号化に使う KID を明示的に選び、選んだ KID と
 * 鍵を CMAF Header の tenc.default_KID、catalog の contentProtections、per-sample 暗号化に
 * 使う。content key はメモリ上だけで保持し、ログ、エラー、共有 URL には載せない。
 * KID は CMSF catalog の defaultKID と CMAF Header の tenc.default_KID に載る公開情報である。
 * 仕様の根拠は draft-ietf-moq-cmsf-02 §5.2 / §5.3 / §5.4 と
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
  const subscriberMode = settings.mode.value !== "publisher";
  const publisherMode = settings.mode.value !== "subscriber";
  const publisherClearKeyVisible = publisherMode && settings.packaging.value === "locmaf";
  const selectedPublisherClearKeyAvailable = publisherClearKeyOptions.some(
    (option) => option.keyId === selectedPublisherClearKeyKid,
  );
  // 行の検証は Subscriber と Publisher の両方が行う。Subscriber は Publisher KID の
  // 選択や packaging に関係なく全行を検証するため、画面の警告も全行の検証結果に従う
  let clearKeyRowsValid = true;
  try {
    parseClearKeyEntries(settings.clearKeyEntries.value);
  } catch {
    clearKeyRowsValid = false;
  }
  const clearKeyFailureActions: string[] = [];
  if (subscriberMode) clearKeyFailureActions.push("Subscribe");
  if (
    publisherClearKeyVisible &&
    selectedPublisherClearKeyKid !== "" &&
    selectedPublisherClearKeyAvailable
  ) {
    clearKeyFailureActions.push("Publish");
  }

  return (
    <section
      class="mt-6 rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-4"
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
          onRemove={(remaining) => {
            // 選択中の KID が残りの行に無いときだけ解除する。編集で KID が変わった
            // 行を削除した場合も、選択中の KID が残っていなければ解除する
            if (!isPublisherClearKeyKidPresent(settings.publisherClearKeyKid.value, remaining)) {
              settings.publisherClearKeyKid.value = "";
            }
          }}
          onUseSample={() => {
            // サンプルを入れたら Publisher でもそのまま使えるよう選択を合わせる。
            // Subscriber モードでは Publisher KID は表示されないが、値は保持される
            settings.publisherClearKeyKid.value = SAMPLE_CLEAR_KEY_KID_HEX;
          }}
          describedBy="clear-keys-help"
          disabled={settings.settingsDisabled.value}
        />
        <div id="clear-keys-help" class="mt-2 space-y-1 text-xs text-slate-500">
          <p>
            Optional. Each row is one KID and content key pair. KID is 32 hexadecimal digits or a
            UUID; Key is the 16-byte content key written as 32 hexadecimal digits. Content keys are
            kept in memory and are never logged, written to the shared URL, or copied to the
            settings snapshot.
          </p>
          {subscriberMode && (
            <p>
              Subscriber: decrypts ClearKey-protected LOCMAF tracks using a KID that matches both
              the CMSF catalog defaultKID and the CMAF Header tenc.default_KID; changes apply when
              the next Subscribe starts.
            </p>
          )}
          {publisherClearKeyVisible && (
            <p>
              Publisher: when a Publisher KID is selected, encrypts LOCMAF tracks with that KID and
              its content key; the same KID is written to the catalog content protection and the
              CMAF Header tenc.default_KID; changes apply when Publish starts.
            </p>
          )}
        </div>
        {!clearKeyRowsValid && clearKeyFailureActions.length > 0 && (
          <p class="mt-3 text-xs text-amber-700" role="alert">
            Some ClearKey rows are invalid (incomplete or malformed rows, or duplicate KIDs).{" "}
            {clearKeyFailureActions.join(" and ")} will fail until every row has a valid KID and
            key, with no duplicate KIDs, or is empty.
          </p>
        )}
        {publisherMode &&
          settings.packaging.value !== "locmaf" &&
          selectedPublisherClearKeyKid !== "" && (
            <p class="mt-3 text-xs text-amber-700" role="alert">
              ClearKey encryption applies only to LOCMAF packaging. Publishing as LOC will not
              encrypt samples even though a Publisher KID is selected. Switch Packaging to LOCMAF to
              encrypt, or continue with LOC unencrypted.
            </p>
          )}
        {publisherClearKeyVisible && (
          <div class="mt-4 max-w-sm">
            <label for="publisherClearKeyKid" class="block text-xs text-slate-500 mb-1">
              Publisher KID
            </label>
            <select
              id="publisherClearKeyKid"
              data-testid="publisher-clear-key-kid"
              value={selectedPublisherClearKeyKid}
              aria-describedby="publisher-clear-key-help"
              disabled={settings.settingsDisabled.value}
              onChange={(event) => {
                settings.publisherClearKeyKid.value = event.currentTarget.value;
              }}
              class="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 bg-white disabled:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed"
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
                The selected Publisher KID is unavailable. Publish will fail until the KID and key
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
