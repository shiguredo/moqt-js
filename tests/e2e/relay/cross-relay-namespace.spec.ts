import { expect, test } from "@playwright/test";
import {
  RELAY_TEST_TIMEOUT_MS,
  closeRelayPage,
  createTestNamespace,
  openRelayPage,
  readNamespaceSubscription,
  requireRelayUris,
  startNamespaceSubscription,
  waitForNamespaceDiscovered,
  waitForNamespaceDone,
} from "./support";

// 2 台のリレーをまたいで namespace の告知が伝わることを検証する
//
// draft-ietf-moq-transport-23 §4.1 (Publishing Namespaces)
// draft-ietf-moq-transport-23 §4.2 (Subscribing to Namespaces)
// draft-ietf-moq-transport-23 §7 (Relays)
//
// 1 台目のリレーへ PUBLISH_NAMESPACE を送り、2 台目のリレーへ SUBSCRIBE_NAMESPACE を
// 送る。下流のリレーが上流の告知を NAMESPACE として列挙し、告知の撤回を
// NAMESPACE_DONE として伝えることを確かめる。単一リレーの告知と発見は別の spec が
// 扱うため、ここではリレー間の伝播だけを見る。
//
// 接続先は TEST_MOQT_URIS (カンマまたは空白区切り) から読む。1 台しか設定されていない
// 環境では skip として記録する。
test("2 台のリレーをまたいで namespace の告知と撤回が伝わる", async ({ browser }) => {
  test.setTimeout(RELAY_TEST_TIMEOUT_MS);

  const uris = requireRelayUris(2);
  if (uris === null) {
    return;
  }
  const publisherUri = uris[0];
  const observerUri = uris[1];
  if (publisherUri === undefined || observerUri === undefined) {
    // requireRelayUris(2) が 2 本以上を保証するため到達しない
    throw new Error("TEST_MOQT_URIS の先頭 2 本を取得できなかった");
  }

  const namespace = createTestNamespace();
  // SUBSCRIBE_NAMESPACE の prefix は先頭フィールドだけにし、NAMESPACE の suffix と
  // 連結して自分の namespace を探す。共有リレーでは同じ prefix の別 namespace も
  // 届くため、比較は完全一致で行う
  const subscribedPrefix = [namespace[0]];
  const publisherPage = await openRelayPage(browser);
  const observerPage = await openRelayPage(browser);
  let publicationId: string | undefined;
  let subscriptionId: string | undefined;

  try {
    // PUBLISH_NAMESPACE が受理され REQUEST_OK が返るまで待つ
    publicationId = await publisherPage.evaluate(
      (options) => window.__moqtE2E.startPublishNamespace(options),
      { url: publisherUri, namespace },
    );
    const activePublicationId = publicationId;
    const publicationStatus = await publisherPage.evaluate(
      (id) => window.__moqtE2E.getPublishNamespace(id),
      activePublicationId,
    );

    expect(publicationStatus.state).toBe("active");
    expect(publicationStatus.namespace).toEqual(namespace);
    expect(publicationStatus.errors).toEqual([]);

    // 2 台目のリレーで namespace の prefix を購読する
    subscriptionId = await startNamespaceSubscription(observerPage, observerUri, subscribedPrefix);
    const activeSubscriptionId = subscriptionId;
    await waitForNamespaceDiscovered(observerPage, activeSubscriptionId, namespace);

    const beforeStop = await readNamespaceSubscription(observerPage, activeSubscriptionId);

    expect(beforeStop.state).toBe("active");
    expect(beforeStop.errors).toEqual([]);
    // 撤回の前に対象の namespace の NAMESPACE_DONE が届いていないこと
    expect(
      beforeStop.done.some(
        (candidate) =>
          candidate.length === namespace.length &&
          candidate.every((field, index) => field === namespace[index]),
      ),
    ).toBe(false);

    // 告知を撤回すると 2 台目のリレー経由で NAMESPACE_DONE が届く
    const stoppedPublication = await publisherPage.evaluate(
      (id) => window.__moqtE2E.stopPublishNamespace(id),
      activePublicationId,
    );
    publicationId = undefined;

    expect(stoppedPublication.state).toBe("closed");

    await waitForNamespaceDone(observerPage, activeSubscriptionId, namespace);

    const afterStop = await readNamespaceSubscription(observerPage, activeSubscriptionId);

    expect(afterStop.errors).toEqual([]);

    // 実際に観測した namespace を失敗時の診断に使えるようログへ残す。接続先は含まれない
    console.log(
      `2 台のリレーをまたいで発見した namespace: ${JSON.stringify(afterStop.namespaces)}`,
    );
  } finally {
    if (publicationId !== undefined) {
      await publisherPage
        .evaluate((id) => window.__moqtE2E.stopPublishNamespace(id), publicationId)
        .catch(() => {});
    }
    if (subscriptionId !== undefined) {
      await observerPage
        .evaluate((id) => window.__moqtE2E.stopSubscribeNamespace(id), subscriptionId)
        .catch(() => {});
    }
    await closeRelayPage(observerPage);
    await closeRelayPage(publisherPage);
  }
});
