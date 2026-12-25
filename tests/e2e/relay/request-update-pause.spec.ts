import { expect, test } from "@playwright/test";
import {
  RELAY_TEST_TIMEOUT_MS,
  closeRelayPage,
  createTestNamespace,
  openRelayPage,
  requireRelayUri,
} from "./support";

// 実リレー経由の REQUEST_UPDATE で PAUSED が publisher まで届くことを検証する
//
// draft-ietf-moq-transport-23 §3.1.1 (Pausing Subscriptions)
// draft-ietf-moq-transport-23 §9.5 (REQUEST_UPDATE)
// draft-ietf-moq-transport-23 §9.19.18 (PAUSED Parameter)
//
// Subscriber.update({ paused: true }) は REQUEST_UPDATE を送り、relay はそれを上流の
// publisher へ転送する。publisher が実際に Object の送信を止めたかは、REQUEST_OK が
// 返っただけでは分からない (REQUEST_OK は relay が要求を受けた時点で返り得る)。
// そのため、停止中に Object の受信数が増えないことと、解除後に増え始めることを
// 実リレーで確かめる。この往復はクライアント単体のテストでは確認できない。
test("実リレーで REQUEST_UPDATE の PAUSED が publisher まで届き、Object が止まって再開する", async ({
  browser,
}) => {
  // 停止の反映待ちと再開の待ちを 2 回ずつ取るため、通常の relay テストより長めにする
  test.setTimeout(RELAY_TEST_TIMEOUT_MS * 2);

  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }

  const namespace = createTestNamespace();
  const publisherPage = await openRelayPage(browser);
  const subscriberPage = await openRelayPage(browser);
  let publisherId: string | undefined;
  let subscriberId: string | undefined;

  try {
    // 映像トラックを配信する。Object が継続的に流れていないと pause の効果を判定できない
    publisherId = await publisherPage.evaluate(
      (options) => window.__moqtE2E.startPublisher(options),
      { url: moqtUri, namespace },
    );
    const activePublisherId = publisherId;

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

    // 低レベル API で video トラックを購読する。high level API は Subscriber を
    // 外へ出さないため、update() を呼ぶこの検証では低レベル API を使う
    subscriberId = await subscriberPage.evaluate(
      (options) => window.__moqtE2E.startLowLevelSubscriber(options),
      { url: moqtUri, namespace, trackName: "video" },
    );
    const activeSubscriberId = subscriberId;

    await expect
      .poll(
        () =>
          subscriberPage.evaluate(
            (id) => window.__moqtE2E.getLowLevelSubscriber(id).objectCount,
            activeSubscriberId,
          ),
        {
          message: "実リレー経由で映像 Object を受信するのを待つ",
          timeout: 30_000,
        },
      )
      .toBeGreaterThan(0);

    // pause を要求する。REQUEST_OK が返っても publisher への反映には少し時間がかかる
    // ため、いったん待ってから受信数が止まっていることを確かめる
    const pausedStatus = await subscriberPage.evaluate(
      (id) => window.__moqtE2E.setLowLevelSubscriberPaused(id, true),
      activeSubscriberId,
    );

    expect(pausedStatus.paused).toBe(true);

    await subscriberPage.waitForTimeout(1_500);
    const settled = await subscriberPage.evaluate(
      (id) => window.__moqtE2E.getLowLevelSubscriber(id),
      activeSubscriberId,
    );
    await subscriberPage.waitForTimeout(1_000);
    const stopped = await subscriberPage.evaluate(
      (id) => window.__moqtE2E.getLowLevelSubscriber(id),
      activeSubscriberId,
    );

    expect(
      stopped.objectCount,
      `pause 中に Object の受信数が増えた (${settled.objectCount} → ${stopped.objectCount})`,
    ).toBe(settled.objectCount);

    // pause を解除すると Object の受信が再開する
    const beforeResume = stopped.objectCount;
    const resumedStatus = await subscriberPage.evaluate(
      (id) => window.__moqtE2E.setLowLevelSubscriberPaused(id, false),
      activeSubscriberId,
    );

    expect(resumedStatus.paused).toBe(false);
    await expect
      .poll(
        () =>
          subscriberPage.evaluate(
            (id) => window.__moqtE2E.getLowLevelSubscriber(id).objectCount,
            activeSubscriberId,
          ),
        {
          message: `pause の解除後に Object の受信が再開するのを待つ (解除前 ${beforeResume} 件)`,
          timeout: 30_000,
        },
      )
      .toBeGreaterThan(beforeResume);

    const finalStatus = await subscriberPage.evaluate(
      (id) => window.__moqtE2E.getLowLevelSubscriber(id),
      activeSubscriberId,
    );

    expect(finalStatus.state).toBe("active");
    expect(finalStatus.errors).toEqual([]);

    // 実際に観測した件数を失敗時の診断に使えるようログへ残す。接続先は含まれない
    console.log(
      `pause 中の受信数: ${stopped.objectCount} 件 (停止の前 ${settled.objectCount} 件)、再開後: ${finalStatus.objectCount} 件`,
    );
  } finally {
    if (subscriberId !== undefined) {
      await subscriberPage
        .evaluate((id) => window.__moqtE2E.stopLowLevelSubscriber(id), subscriberId)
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
