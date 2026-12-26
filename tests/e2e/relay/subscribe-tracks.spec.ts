import { expect, test, type Browser, type Page } from "@playwright/test";
import {
  RELAY_TEST_TIMEOUT_MS,
  closeRelayPage,
  createTestNamespace,
  openRelayPage,
  requireRelayUri,
  requireRelayUris,
} from "./support";

/**
 * Track Namespace Prefix が Publisher の namespace の先頭と一致するかを返す
 *
 * draft-ietf-moq-transport-23 §2.4.2 (Namespace Prefix Matching):
 * 要求の prefix は、その全フィールドが Track Namespace の先頭と等しいときに一致する。
 */
function matchesNamespacePrefix(prefix: string[], namespace: string[]): boolean {
  if (prefix.length > namespace.length) {
    return false;
  }
  return prefix.every((field, index) => field === namespace[index]);
}

/**
 * 接続先の MOQT URI に認可トークンが設定されていることを確かめる
 *
 * 実リレー E2E のうち認可のある relay を前提にするテストが使う。接続 URI の
 * msf fragment に cat があり SETUP に AUTHORIZATION TOKEN が載るかを connectRelay で
 * 確認する。設定されていない環境では skip として記録し、暗黙の成功にしない。
 */
async function requireRelayAuthorizationToken(page: Page, moqtUri: string): Promise<void> {
  const result = await page.evaluate((options) => window.__moqtE2E.connectRelay(options), {
    url: moqtUri,
  });
  test.skip(
    !result.authorizationTokenPresent,
    "接続先の MOQT URI に認可トークンが設定されていないため、認可のあるリレーのテストを実行しない",
  );
}

/**
 * TEST_MOQT_URIS から 2 台のリレーの URI を取得する
 */
function requireTwoRelayUris(): [string, string] | null {
  const uris = requireRelayUris(2);
  if (uris === null) {
    return null;
  }
  const [publisherUri, subscriberUri] = uris;
  if (publisherUri === undefined || subscriberUri === undefined) {
    // requireRelayUris(2) が 2 本以上を保証するため到達しない
    throw new Error("TEST_MOQT_URIS の先頭 2 本を取得できなかった");
  }
  return [publisherUri, subscriberUri];
}

/**
 * 2 台のリレーをまたぐ SUBSCRIBE_TRACKS の検証本体
 *
 * Publisher を 1 台目のリレーへ、Subscriber を 2 台目のリレーへ接続する。2 台目は
 * 1 台目へ上流の SUBSCRIBE_TRACKS を送り、それを受けた 1 台目が Publisher へ
 * SUBSCRIBE_TRACKS を転送する。認可トークンが設定された接続で実行する場合は、
 * 結果 PUBLISH が relay に拒否されず、下流の購読者が結果 PUBLISH 経由で映像 Object を
 * 受信できることも確認する。
 */
async function runTwoRelaySubscribeTracks(
  browser: Browser,
  publisherUri: string,
  subscriberUri: string,
  options: { requireAuthorizationTokens: boolean },
): Promise<void> {
  const namespace = createTestNamespace();
  const publisherPage = await openRelayPage(browser);
  let subscriberPage: Page;
  try {
    subscriberPage = await openRelayPage(browser);
  } catch (error) {
    await closeRelayPage(publisherPage);
    throw error;
  }
  let publisherId: string | undefined;
  let tracksSubscriberId: string | undefined;

  try {
    if (options.requireAuthorizationTokens) {
      await requireRelayAuthorizationToken(publisherPage, publisherUri);
      await requireRelayAuthorizationToken(subscriberPage, subscriberUri);
    }

    publisherId = await publisherPage.evaluate(
      (options) => window.__moqtE2E.startPublisher(options),
      { url: publisherUri, namespace, announceNamespace: true },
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

    tracksSubscriberId = await subscriberPage.evaluate(
      (options) => window.__moqtE2E.startTracksSubscriber(options),
      { url: subscriberUri, trackNamespacePrefix: namespace },
    );
    const activeTracksSubscriberId = tracksSubscriberId;

    await expectTracksPublicationReceived(subscriberPage, activeTracksSubscriberId, "video");

    const tracksStatus = await subscriberPage.evaluate(
      (id) => window.__moqtE2E.getTracksSubscriber(id),
      activeTracksSubscriberId,
    );
    const videoPublication = tracksStatus.publications.find(
      (publication) => publication.trackName === "video",
    );

    // 1. Subscriber が PUBLISH を受け取っている
    expect(videoPublication).toBeDefined();

    for (const publication of tracksStatus.publications) {
      expect(publication.namespace).toEqual(namespace);
    }
    // 2. 結果 PUBLISH で映像の Object を受信している
    const receivedObjects = await expectTracksObjectsReceived(
      subscriberPage,
      activeTracksSubscriberId,
      "video",
    );
    console.log(`2 台のリレーをまたいだ結果 PUBLISH で受信した映像 Object 数: ${receivedObjects}`);

    // relay は PUBLISH の後に上流へ通常 SUBSCRIBE を送り、クライアント専用の
    // moqt-js が拒否すると PUBLISH 購読を打ち切ることがある。セッションの state と
    // errors はこの打ち切りの影響で時点によって変わるため assert しない。
    const publisherStatus = await publisherPage.evaluate(
      (id) => window.__moqtE2E.getPublisher(id),
      activePublisherId,
    );

    console.log(
      `2 台のリレーをまたいで publisher が受信した SUBSCRIBE_TRACKS: ${JSON.stringify(
        publisherStatus.subscribeTracks,
      )}`,
    );

    // 3. 2 台目のリレーが 1 台目へ送った上流の SUBSCRIBE_TRACKS が Publisher まで
    // 届いていること。prefix は relay が広げる場合があるため、namespace の先頭との
    // 一致だけを確かめる
    expect(publisherStatus.subscribeTracks.received).toBeGreaterThan(0);

    for (const request of publisherStatus.subscribeTracks.requests) {
      expect(matchesNamespacePrefix(request.trackNamespacePrefix, namespace)).toBe(true);
      expect(request.accepted).toBe(true);
    }
  } finally {
    if (tracksSubscriberId !== undefined) {
      await subscriberPage
        .evaluate((id) => window.__moqtE2E.stopTracksSubscriber(id), tracksSubscriberId)
        .catch(() => {});
    }
    if (publisherId !== undefined) {
      await publisherPage
        .evaluate((id) => window.__moqtE2E.stopPublisher(id), publisherId)
        .catch(() => {});
    }
    await Promise.allSettled([closeRelayPage(subscriberPage), closeRelayPage(publisherPage)]);
  }
}

/**
 * SUBSCRIBE_TRACKS で指定した Track の PUBLISH が届くまで待つ
 *
 * SUBSCRIBE_TRACKS の REQUEST_OK が返った後に PUBLISH が新しい双方向ストリームで届く。
 * catalog と video は別の PUBLISH であり、catalog だけが届いた時点で video を探すと
 * 遅い runner でだけ落ちる。Track 名を指定して、その PUBLISH の到着を待つ。
 */
async function expectTracksPublicationReceived(
  subscriberPage: Awaited<ReturnType<typeof openRelayPage>>,
  tracksSubscriberId: string,
  trackName: string,
): Promise<void> {
  await expect
    .poll(
      () =>
        subscriberPage.evaluate(
          ({ id, name }) =>
            window.__moqtE2E
              .getTracksSubscriber(id)
              .publications.some((publication) => publication.trackName === name),
          { id: tracksSubscriberId, name: trackName },
        ),
      {
        message: `SUBSCRIBE_TRACKS の ${trackName} の PUBLISH が届くのを待つ`,
        timeout: 30_000,
      },
    )
    .toBe(true);
}

/**
 * SUBSCRIBE_TRACKS の結果 PUBLISH で、指定した Track の Object を受信するまで待つ
 *
 * PUBLISH の到着だけでは配送は確認できない。受信した Object 数が増えるまで待つ。
 * 同じ Track 名の PUBLISH が複数ある場合は、いずれかの Object 数が増えればよい。
 */
async function expectTracksObjectsReceived(
  subscriberPage: Awaited<ReturnType<typeof openRelayPage>>,
  tracksSubscriberId: string,
  trackName: string,
): Promise<number> {
  let count = 0;

  await expect
    .poll(
      async () => {
        count = await subscriberPage.evaluate(
          ({ id, name }) =>
            window.__moqtE2E
              .getTracksSubscriber(id)
              .publications.filter((publication) => publication.trackName === name)
              .reduce((total, publication) => total + publication.objectCount, 0),
          { id: tracksSubscriberId, name: trackName },
        );
        return count;
      },
      {
        message: `SUBSCRIBE_TRACKS の ${trackName} の Object を受信するのを待つ`,
        timeout: 30_000,
      },
    )
    .toBeGreaterThan(0);

  return count;
}

// 単一リレーで SUBSCRIBE_TRACKS を送り、Publisher と Subscriber を同じリレーへ接続する。
//
// draft-ietf-moq-transport-23 §3.6 (Subscribing to Tracks by Prefix)
// draft-ietf-moq-transport-23 §9.17 (SUBSCRIBE_TRACKS)
// draft-ietf-moq-transport-23 §9.8 (PUBLISH)
//
// Publisher は announceNamespace: true にして PUBLISH の後に PUBLISH_NAMESPACE を送る
// (§4.1 / §7.7)。namespace を告知していない publisher には、リレーが namespace 購読を
// ルーティングしないためである (§7.7 の MUST)。
//
// 単一リレーでは、リレーが Publisher から直接 PUBLISH を受けているため、受信した
// SUBSCRIBE_TRACKS を上流の Publisher へ転送せずに自身で処理する実装があり得る。
// そのため Publisher 側の観測は「送られた場合だけ、prefix が一致して受理されている」
// ことを確かめ、0 件を失敗にしない。
//
// 2026-11-15 の実測では、検証環境のリレーは SUBSCRIBE_TRACKS を Publisher へ転送し、
// Publisher が返した catalog と video の PUBLISH を受理した (Publisher 側の受信記録も
// prefix が一致して受理済み)。2026-11-16 には、返却 PUBLISH の Subgroup ID を Track 全体で
// 共有する修正と、relay の打ち切りで publisher セッションを閉じない修正の後に、
// 結果 PUBLISH で映像の Object が届くことも確認した。
// そのためこのテストは PUBLISH の受理と映像 Object の受信の両方を固定する。
test("実リレーで SUBSCRIBE_TRACKS が publisher に転送され、PUBLISH と映像 Object が届く", async ({
  browser,
}) => {
  test.setTimeout(RELAY_TEST_TIMEOUT_MS);

  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }
  const namespace = createTestNamespace();
  const publisherPage = await openRelayPage(browser);
  const subscriberPage = await openRelayPage(browser);
  let publisherId: string | undefined;
  let tracksSubscriberId: string | undefined;

  try {
    // PUBLISH と PUBLISH_NAMESPACE を同じセッションで行う。start() は RELAY_OK まで
    // 待つため、解決した時点で namespace の告知は受理されている
    publisherId = await publisherPage.evaluate(
      (options) => window.__moqtE2E.startPublisher(options),
      { url: moqtUri, namespace, announceNamespace: true },
    );
    const activePublisherId = publisherId;

    // 映像の Object が実際に流れ始めてから SUBSCRIBE_TRACKS を送る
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

    // 同じ namespace を prefix として SUBSCRIBE_TRACKS する。subscribeTracks() は
    // REQUEST_OK を受信すると解決する
    tracksSubscriberId = await subscriberPage.evaluate(
      (options) => window.__moqtE2E.startTracksSubscriber(options),
      { url: moqtUri, trackNamespacePrefix: namespace },
    );
    const activeTracksSubscriberId = tracksSubscriberId;

    await expectTracksPublicationReceived(subscriberPage, activeTracksSubscriberId, "video");

    const tracksStatus = await subscriberPage.evaluate(
      (id) => window.__moqtE2E.getTracksSubscriber(id),
      activeTracksSubscriberId,
    );
    const videoPublication = tracksStatus.publications.find(
      (publication) => publication.trackName === "video",
    );

    // 1. Subscriber が PUBLISH を受け取っている
    expect(videoPublication).toBeDefined();

    // PUBLISH の namespace は要求した prefix と PUBLISH の suffix を連結した値であり、
    // prefix が namespace 全体なので namespace と一致する
    for (const publication of tracksStatus.publications) {
      expect(publication.namespace).toEqual(namespace);
    }
    // 2. 結果 PUBLISH で映像の Object を受信している
    const receivedObjects = await expectTracksObjectsReceived(
      subscriberPage,
      activeTracksSubscriberId,
      "video",
    );
    console.log(`SUBSCRIBE_TRACKS の結果 PUBLISH で受信した映像 Object 数: ${receivedObjects}`);

    // relay は PUBLISH の後に上流へ通常 SUBSCRIBE を送り、クライアント専用の
    // moqt-js が拒否すると PUBLISH 購読を打ち切ることがある。セッションの state と
    // errors はこの打ち切りの影響で時点によって変わるため assert しない。
    const publisherStatus = await publisherPage.evaluate(
      (id) => window.__moqtE2E.getPublisher(id),
      activePublisherId,
    );

    // 実際に観測した件数と prefix を失敗時の診断に使えるようログへ残す。接続先は
    // 含まれない (namespace はテストごとに作る乱数)
    console.log(
      `単一リレーで publisher が受信した SUBSCRIBE_TRACKS: ${JSON.stringify(
        publisherStatus.subscribeTracks,
      )}`,
    );

    // 3. Publisher 側の記録。単一リレーでは 0 件があり得るため、送られた場合だけ
    // prefix の一致と受理を確かめる
    for (const request of publisherStatus.subscribeTracks.requests) {
      expect(matchesNamespacePrefix(request.trackNamespacePrefix, namespace)).toBe(true);
      expect(request.accepted).toBe(true);
    }
  } finally {
    if (tracksSubscriberId !== undefined) {
      await subscriberPage
        .evaluate((id) => window.__moqtE2E.stopTracksSubscriber(id), tracksSubscriberId)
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

// 2 台のリレーをまたいで SUBSCRIBE_TRACKS を通す。
//
// draft-ietf-moq-transport-23 §3.6 (Subscribing to Tracks by Prefix)
// draft-ietf-moq-transport-23 §4.1 (Publishing Namespaces)
//
// Publisher を 1 台目のリレーへ、Subscriber を 2 台目のリレーへ接続する。2 台目は
// 1 台目へ上流の SUBSCRIBE_TRACKS を送り、それを受けた 1 台目が Publisher へ
// SUBSCRIBE_TRACKS を転送する構成を検証する。単一リレーの経路と違い、Publisher 側の
// 観測を必須にできるため、ここでは受信 0 件を失敗にする。
//
// 接続先は TEST_MOQT_URIS (カンマまたは空白区切り) から読む。1 台しか設定されていない環境では
// skip として記録する。
test("2 台のリレーをまたぐ SUBSCRIBE_TRACKS で PUBLISH が上流の publisher へ転送される", async ({
  browser,
}) => {
  test.setTimeout(RELAY_TEST_TIMEOUT_MS);

  const uris = requireTwoRelayUris();
  if (uris === null) {
    return;
  }
  await runTwoRelaySubscribeTracks(browser, uris[0], uris[1], {
    requireAuthorizationTokens: false,
  });
});

// 認可トークンが設定された接続で、SUBSCRIBE_TRACKS の結果 PUBLISH が relay に
// 拒否されず、下流の購読者が結果 PUBLISH 経由で映像 Object を受信できることを確認する。
//
// draft-ietf-moq-msf-02 §11.5.3 (Presenting Authorization)
//
// 接続先の MOQT URI に認可トークンが設定されていない環境では skip として記録し、
// 暗黙の成功にしない。
test("認可トークン付きの 2 台のリレーで SUBSCRIBE_TRACKS の結果 PUBLISH が拒否されない", async ({
  browser,
}) => {
  test.setTimeout(RELAY_TEST_TIMEOUT_MS);

  const uris = requireTwoRelayUris();
  if (uris === null) {
    return;
  }
  await runTwoRelaySubscribeTracks(browser, uris[0], uris[1], {
    requireAuthorizationTokens: true,
  });
});
