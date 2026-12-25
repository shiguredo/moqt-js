import { expect, test } from "@playwright/test";
import {
  RELAY_TEST_TIMEOUT_MS,
  closeRelayPage,
  createTestNamespace,
  openRelayPage,
  requireRelayUri,
} from "./support";

// 実リレーに対する TRACK_STATUS の往復を検証する
//
// draft-ietf-moq-transport-23 §9.12 (TRACK_STATUS)
// draft-ietf-moq-transport-23 §9.3 (REQUEST_OK)
//
// TRACK_STATUS の応答の読み取りは合成ストリームを注入する単体テストで覆われているが、
// 実リレーが TRACK_STATUS を処理できるか、既存 track にどんな LARGEST_OBJECT や Track
// Properties を返すかは実ワイヤでしか確認できない。ここでは既存 track が REQUEST_OK で
// 解決することと、未知 track が REQUEST_ERROR で失敗することを固定する。応答の値そのものは
// relay の実装に依存するため、値の内訳はログに残して失敗時の診断に使う。
test("実リレーで TRACK_STATUS が既存 track の REQUEST_OK と未知 track の REQUEST_ERROR を返す", async ({
  browser,
}) => {
  test.setTimeout(RELAY_TEST_TIMEOUT_MS);

  const moqtUri = requireRelayUri();
  if (moqtUri === null) {
    return;
  }

  const namespace = createTestNamespace();
  const publisherPage = await openRelayPage(browser);
  const queryPage = await openRelayPage(browser);
  let publisherId: string | undefined;

  try {
    // 問い合わせ対象の track を実在させる。Publisher がフレームを送り始めてから
    // TRACK_STATUS を送ることで、LARGEST_OBJECT を持つ応答を期待できる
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

    // 既存 track の TRACK_STATUS は REQUEST_OK で解決する
    const existing = await queryPage.evaluate(
      (options) => window.__moqtE2E.queryTrackStatus(options),
      {
        url: moqtUri,
        namespace,
        trackName: "video",
        includeProperties: true,
      },
    );

    expect(existing.state, `TRACK_STATUS の結果: ${JSON.stringify(existing)}`).toBe("ok");
    expect(existing.isRequestError).toBe(false);
    expect(existing.error).toBeNull();
    expect(existing.elapsedMs).toBeGreaterThan(0);

    // 実際に観測したパラメータと Track Properties を失敗時の診断に使えるよう残す。
    // 値の内訳は relay の実装に依存するため、このテストでは個数を固定しない
    console.log(
      `TRACK_STATUS (既存 track): parameters=${JSON.stringify(existing.parameters)} trackProperties=${JSON.stringify(existing.trackProperties)} elapsedMs=${existing.elapsedMs}`,
    );

    // 未知 track の TRACK_STATUS は REQUEST_ERROR で失敗する
    const missing = await queryPage.evaluate(
      (options) => window.__moqtE2E.queryTrackStatus(options),
      {
        url: moqtUri,
        namespace,
        trackName: `missing-${crypto.randomUUID()}`,
      },
    );

    expect(missing.state, `TRACK_STATUS の結果: ${JSON.stringify(missing)}`).toBe("error");
    expect(missing.isRequestError).toBe(true);
    expect(missing.code).not.toBeNull();

    console.log(
      `TRACK_STATUS (未知 track): code=${missing.code?.toString() ?? "-"} error=${missing.error ?? "-"}`,
    );
  } finally {
    if (publisherId !== undefined) {
      await publisherPage
        .evaluate((id) => window.__moqtE2E.stopPublisher(id), publisherId)
        .catch(() => {});
    }
    await closeRelayPage(queryPage);
    await closeRelayPage(publisherPage);
  }
});
