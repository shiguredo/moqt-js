import { expect, test } from "@playwright/test";
import {
  RELAY_TEST_TIMEOUT_MS,
  closeRelayPage,
  createTestNamespace,
  openRelayPage,
  requireRelayUris,
} from "./support";

// 2 台のリレーをまたいで、通常の SUBSCRIBE が上流の publisher まで届くことを検証する
//
// draft-ietf-moq-transport-23 §3.1 (Subscriptions)
// draft-ietf-moq-transport-23 §7 (Relays)
//
// Publisher を 1 台目のリレーへ、Subscriber を 2 台目のリレーへ接続する。2 台目の
// リレーは namespace の告知を 1 台目から受け取り、SUBSCRIBE を上流へ転送する。
// この経路はクライアント単体のテストでは確認できず、2 台のリレーを用意しないと
// 到達しない。SUBSCRIBE_TRACKS の経路は別の spec が扱うため、ここでは high level API が
// 送る通常の SUBSCRIBE (catalog と video) だけを確かめる。
//
// 接続先は TEST_MOQT_URIS (カンマまたは空白区切り) から読む。1 台しか設定されていない
// 環境では skip として記録する。
test("2 台のリレーをまたぐ SUBSCRIBE で上流の publisher の映像を受信できる", async ({
  browser,
}) => {
  test.setTimeout(RELAY_TEST_TIMEOUT_MS);

  const uris = requireRelayUris(2);
  if (uris === null) {
    return;
  }
  const publisherUri = uris[0];
  const subscriberUri = uris[1];
  if (publisherUri === undefined || subscriberUri === undefined) {
    // requireRelayUris(2) が 2 本以上を保証するため到達しない
    throw new Error("TEST_MOQT_URIS の先頭 2 本を取得できなかった");
  }

  const namespace = createTestNamespace();
  const publisherPage = await openRelayPage(browser);
  const subscriberPage = await openRelayPage(browser);
  let publisherId: string | undefined;
  let subscriberId: string | undefined;

  try {
    // Publisher は namespace を告知する。下流のリレーはこの告知で namespace の持ち主を
    // 知り、SUBSCRIBE を上流へ転送する (draft-ietf-moq-transport-23 §7.7)
    publisherId = await publisherPage.evaluate(
      (options) => window.__moqtE2E.startPublisher(options),
      { url: publisherUri, namespace, announceNamespace: true },
    );
    const activePublisherId = publisherId;

    await expect
      .poll(
        () =>
          publisherPage.evaluate(
            (id) => window.__moqtE2E.getPublisher(id).state,
            activePublisherId,
          ),
        {
          message: "Publisher が実リレーで publishing になるのを待つ",
          timeout: 30_000,
        },
      )
      .toBe("publishing");

    // catalog と映像の Object が実際に流れ始めてから購読を開始する。まだ何も配信されて
    // いない状態で購読すると、cache の有無によって結果が変わってしまう
    await expect
      .poll(
        () =>
          publisherPage.evaluate(
            (id) => window.__moqtE2E.getPublisher(id).framesSent,
            activePublisherId,
          ),
        {
          message: "Publisher が映像フレームを送信し始めるのを待つ",
          timeout: 30_000,
        },
      )
      .toBeGreaterThan(0);

    // 2 台目のリレーへ接続する。startSubscriber() は catalog の購読と catalog に載った
    // 映像トラックの購読を順に行い、最初のフレームの受信まで待つ
    subscriberId = await subscriberPage.evaluate(
      (options) => window.__moqtE2E.startSubscriber(options),
      { url: subscriberUri, namespace },
    );
    const activeSubscriberId = subscriberId;

    await expect
      .poll(
        () =>
          subscriberPage.evaluate(
            (id) => window.__moqtE2E.getSubscriber(id).hasCatalog,
            activeSubscriberId,
          ),
        {
          message: "2 台目のリレー経由で catalog を受信するのを待つ",
          timeout: 30_000,
        },
      )
      .toBe(true);

    await expect
      .poll(
        () =>
          subscriberPage.evaluate(
            (id) => window.__moqtE2E.getSubscriber(id).framesReceived,
            activeSubscriberId,
          ),
        {
          message: "2 台目のリレー経由で映像フレームを受信するのを待つ",
          timeout: 30_000,
        },
      )
      .toBeGreaterThan(0);

    const subscriberStatus = await subscriberPage.evaluate(
      (id) => window.__moqtE2E.getSubscriber(id),
      activeSubscriberId,
    );

    expect(subscriberStatus.errors).toEqual([]);
    expect(subscriberStatus.hasVideoTrack).toBe(true);

    // 実際に観測した件数を失敗時の診断に使えるようログへ残す。接続先は含まれない
    console.log(`2 台のリレーをまたいで受信した映像フレーム数: ${subscriberStatus.framesReceived}`);
  } finally {
    if (subscriberId !== undefined) {
      await subscriberPage
        .evaluate((id) => window.__moqtE2E.stopSubscriber(id), subscriberId)
        .catch(() => {});
    }
    if (publisherId !== undefined) {
      await publisherPage
        .evaluate((id) => window.__moqtE2E.stopPublisher(id), publisherId)
        .catch(() => {});
    }
    await closeRelayPage(subscriberPage);
    await closeRelayPage(publisherPage);
  }
});
