# SUBSCRIBE_TRACKS の結果 PUBLISH に配信者の AUTHORIZATION_TOKEN を載せる

- Created: 2026-12-27
- Completed: 2026-12-27
- Branch: feature/fix-subscribe-tracks-result-publish-authorization-token
- Polished: 2026-12-27

## 目的

draft-ietf-moq-transport-23 §9.19.2 (AUTHORIZATION TOKEN Parameter) は、SUBSCRIBE_TRACKS に載っていた AUTHORIZATION_TOKEN を結果 PUBLISH へコピーすることを MUST NOT と定める。
一方、draft-ietf-moq-msf-02 §11.5.3 (Presenting Authorization) は、track に紐づくトークンを、その track に関係し AUTHORIZATION_TOKEN を受け付けるすべての制御メッセージへ MUST で載せると定めており、SETUP に載せている場合も免除されない。
結果 PUBLISH は配信者が送る新しい PUBLISH であり、AUTHORIZATION_TOKEN を受け付ける制御メッセージである (draft-ietf-moq-transport-23 §9.8 (PUBLISH))。
配信者自身のトークンが結果 PUBLISH に載らないため、PUBLISH ごとに認可する relay は結果 PUBLISH をすべて拒否する。
SUBSCRIBE_TRACKS のトークンはコピーせず、元の PUBLISH に指定された配信者自身のトークンを結果 PUBLISH に載せる。

## 現状

- `src/session/publishedTracks.ts` の `publishedTracksPublishTrackIfMatching` は `requestsPublishFromSubscribeTracks` に `publishOptions: { paused: subscription.paused }` だけを渡し、`PublishedTrackState` は元の PUBLISH の AUTHORIZATION_TOKEN を保持しない。
  `Session.publish` の `authorizationToken` は元の PUBLISH にだけ載り、結果 PUBLISH には届かない。
- `publishedTracksRegisterPublisher` は `trackProperties` と `expires` を受けるが、トークンは受けない。トークンを保持しないため、同じ Track を複数回 publish した場合にどのトークンを使うかも決まっていない。
- 公開の DevTools を使った手元の実測では、認可のある relay で、配信側の `Session.publish` と視聴側の個別 `SUBSCRIBE` は成功するのに、SUBSCRIBE_TRACKS が一致した 4 Track (catalog / video / audio / events) への結果 PUBLISH はすべて `UNAUTHORIZED` で拒否された。
  配信側のアプリには失敗が伝わらない (`publishedTracksPublishTrackIfMatching` は結果 PUBLISH の reject が `RequestError` のとき、何も通知せずに戻る)。
  視聴側は個別 SUBSCRIBE で映像を受信できるため、この失敗に気づきにくい。
- 同じ実測で、配信側のクライアントの 1 か所だけを書き換えて `session.setupAuthorizationToken` を結果 PUBLISH へ足すと、結果 PUBLISH はトークンなしの 35〜46 バイトから約 2,700 バイトになり、relay の拒否は 4 件から 0 件になった。映像は届き、認可された後も Object 数は変更前と同程度で、二重送信は見られなかった。この実測で確かめたのは `USE_VALUE` のトークンだけであり、リポジトリ内の自動テストでは再現していない。完了条件の実リレー E2E でこの経路を確認する。
- `src/session/publishedTracks.ts` の `PUBLISH_COPYABLE_PARAMETER_TYPES` と `publishedTracksBuildPublishParameters` は「AUTHORIZATION_TOKEN は §9.19.2 の MUST NOT によりコピーしない」、
  `src/session/requests.ts` の `SubscribeTracksPublishOptions.publishOptions` は「AUTHORIZATION_TOKEN は §9.19.2 の MUST NOT により結果 PUBLISH に載せない」としている。後者はコピー禁止の範囲を広げて読める。
  コピー禁止の範囲は SUBSCRIBE_TRACKS から結果 PUBLISH へのコピーだけであり、配信者自身のトークンを載せることまで禁じていない。
- `issues/closed/0960-add-publisher-subscribe-tracks.md` の「結果 PUBLISH には載せない」は、SUBSCRIBE_TRACKS の AUTHORIZATION_TOKEN をコピーしないことを指す。配信者自身のトークンまで禁じる趣旨ではない。
- 既存の `src/session/publishedTracks.test.ts` の「結果 PUBLISH に §9.8 の parameter と SUBSCRIBE_TRACKS_ID を載せる」は、トークンを指定していない publish に対して AUTHORIZATION_TOKEN が載らないことを検査しており、SUBSCRIBE_TRACKS のトークンがコピーされないことの検査として正しい。修正後もこの検査は維持する。

## 設計方針

- アプリが `Session.publish` に渡した `PublishOptions.authorizationToken` を、Publisher ごとに `PublishedTrackState` へ保持する。`publishedTracksRegisterPublisher` に `expires` と同じように渡し、`Uint8Array` の変更に備えてコピーする。SETUP の Alias の登録成否はピアの SETUP 受信後に確定し、後から DELETE で変わるため、保持するのはアプリが指定したトークンとし、結果 PUBLISH の送信時に改めて正規化する。
- 同じ Full Track Name の生存しているアプリ Publisher が複数ある場合、結果 PUBLISH には最後に登録された Publisher のトークンを使う。
  トークンを持たない Publisher は飛ばし、トークンを持つ生存中の Publisher が 1 つもなければ AUTHORIZATION_TOKEN を付けない。
  `PublishedTrackState` が保持する Track Properties と EXPIRES は既存どおり最初の PUBLISH の値を維持する。
  トークンは Track の属性ではなく操作ごとの認可であり、期限切れや、アプリが新しいトークンで同じ Track を再 publish して更新することがあるため、最初の値を固定しない。
  - Publisher が done / peer cancel / PUBLISH_ERROR で終了したら、その Publisher のトークンは選択対象から外れる。最初の Publisher が終了しても、残っている生存中の Publisher のトークンを使う。
  - トークンが期限切れかどうか、そのトークンが relay に認可されるかはライブラリが汎用に判定できない。
    アプリが新しいトークンで同じ Track を publish すると、その Publisher が最後の登録になるため、新しい結果 PUBLISH では新しいトークンが使われる。
    現在の moqt-js には Publisher 側の REQUEST_UPDATE を送る API がないため、確立済みの結果 PUBLISH のトークンをアプリから更新する手段はない。
    プロトコル上は draft-ietf-moq-transport-23 §9.5 (REQUEST_UPDATE) により PUBLISH の送信者も同じストリームで AUTHORIZATION_TOKEN を更新できるため、将来の選択肢にはなる。
    同じ SUBSCRIBE_TRACKS で同じ Track を再 PUBLISH することは draft-ietf-moq-transport-23 §9.5.2 (Updating Namespace Subscriptions) の MUST NOT である。
    アプリが新しいトークンで同じ Track を再 publish した後、購読者が再度 SUBSCRIBE_TRACKS を送ると、新しい結果 PUBLISH に新しいトークンが載る。
- `publishedTracksPublishTrackIfMatching` は選んだトークンを `publishOptions.authorizationToken` に設定して `requestsPublishFromSubscribeTracks` を呼ぶ。`extraParameters` には入れない。`requestsPublishInternal` の既存の正規化・予約・パラメータ組み立て・送信の経路を通す。
- 結果 PUBLISH のトークンは、`requestsPublishInternal` の `origin === "subscribe-tracks"` の経路で次の順に処理する。
  `requestsNormalizeAuthorizationToken` で SETUP に登録した Alias を正規化する (draft-ietf-moq-transport-23 §8.9 / §9.1.4 (AUTHORIZATION TOKEN))。
  その後に `DELETE` は `requestsTokenUnlessDelete` で落とす。
  正規化後に `REGISTER` が残っていれば `USE_VALUE` へ変換する。
  SETUP の Alias など、正規化で `USE_ALIAS` になったトークンはそのまま使う。
  - `REGISTER` を残したまま送ると、元の PUBLISH と同じ Alias の再登録になり、受信側は DUPLICATE_AUTH_TOKEN_ALIAS でセッションを閉じる (draft-ietf-moq-transport-23 §8.9 (Authorization Token Compression))。
    元の PUBLISH の `REGISTER` を `USE_ALIAS` に変換しても、元の PUBLISH の応答を受け取る前はその REGISTER とは別のストリームで使えない (§8.9 の MUST NOT)。
    結果 PUBLISH は元の PUBLISH の送信前に送られ得るため、この `USE_ALIAS` は使えない。
    `USE_VALUE` は Alias を使わず Token Type と Token Value を直接含めるもので、同じ効果を持つ (§8.9)。
    また、未応答の `USE_ALIAS` は送信側の `reserveAuthorizationTokenForSend` でもローカルエラーになり、結果 PUBLISH は送信されず `PUBLISH_SKIPPED` になる。
  - `USE_ALIAS` は、その Alias が登録済みで応答を受け取っている場合に限りそのまま使える。
    元の PUBLISH が `USE_ALIAS` を使えた時点でその条件は満たしている。
    SETUP の Alias の扱いは既存の `normalizeAuthorizationTokenForSend` に従う (登録成功なら `USE_ALIAS`、失敗なら `USE_VALUE`)。
    SETUP の Alias が DELETE で退役した後の `REGISTER` は `USE_VALUE` になる。
    結果 PUBLISH に使うトークンが SETUP の Alias ではない `USE_ALIAS` で、その Alias が後から DELETE された場合、ライブラリはその Alias の値を保持していないため `USE_VALUE` に復元できない。アプリは新しいトークンで publish する。
  - `DELETE` は Alias の退役であり、認可トークンではない。結果 PUBLISH に載せない。
- 結果 PUBLISH に使えるトークンを持つ生存中の Publisher が 1 つもない場合 (元の PUBLISH にトークンを指定していない場合を含む) は、結果 PUBLISH に AUTHORIZATION_TOKEN を付けない。SETUP にトークンを載せていても、`Session.publish` にトークンを渡していなければ自動で補わない。低レベル API の利用者は `Session.setupAuthorizationToken` を `Session.publish` にも渡す必要があり、高レベル API は既にそうしている。
- SUBSCRIBE_TRACKS の AUTHORIZATION_TOKEN は引き続き結果 PUBLISH にコピーしない (§9.19.2 の MUST NOT)。`PUBLISH_COPYABLE_PARAMETER_TYPES` の対象と、`FILL_PARAMETERS` を載せない既存の制限は変更しない。既存のコメントとテストのメッセージは「SUBSCRIBE_TRACKS のトークンはコピーしない」「トークンを指定していない publish では載せない」と範囲を明確にする。
- draft-ietf-moq-transport-23 §9.8 (PUBLISH) は受信者が配信者の認可を検証すると定め、draft-ietf-moq-msf-02 §11.5.3 は track に紐づくトークンがある場合に PUBLISH へ付与する MUST を定める。
  この事象の relay のように、track の認可を PUBLISH ごとに AUTHORIZATION_TOKEN で要求する relay は、AUTHORIZATION_TOKEN のない PUBLISH を拒否するのが正しい。
  仕様は認可手段をトークンに限定していないため、すべての relay がトークンなしの PUBLISH を拒否しなければならないわけではない。
  修正は配信側が送る結果 PUBLISH に限定し、この事象の relay の認可を緩めない。

## 完了条件

- `Session.publish` にトークン A を指定し、SUBSCRIBE_TRACKS に別のトークン B を指定すると、結果 PUBLISH に A が載り、B は載らない。トークンを指定していない publish では、既存のテストのとおり結果 PUBLISH に AUTHORIZATION_TOKEN が載らない。
- 正規化後に REGISTER が残るトークン (SETUP に登録した Alias と Token Type / Token Value も一致しない REGISTER) を `Session.publish` に指定したとき、元の PUBLISH の PUBLISH_OK を返す前に生成される結果 PUBLISH の AUTHORIZATION_TOKEN が USE_VALUE になり、REGISTER にも未応答の USE_ALIAS にもならない。Token Type と Token Value は元のトークンと同じである。
- 同じ Full Track Name をトークン A、B の順に publish した場合、新しい SUBSCRIBE_TRACKS への結果 PUBLISH には最後に登録された生存中の Publisher の B が載る。B の Publisher が終了した後は A が載る。トークンを持つ生存中の Publisher がなければ載らない。
- SETUP に登録した Alias の正規化 (登録成功は USE_ALIAS、失敗は USE_VALUE、DELETE 後の REGISTER は USE_VALUE)、USE_ALIAS の再利用、DELETE を引き継がないことは、既存の `normalizeAuthorizationTokenForSend` / `requestsTokenUnlessDelete` の経路を使い、結果 PUBLISH の経路でも壊れないことをテストで確認する。
- `docs/LOW_LEVEL_API.md` の「受信 SUBSCRIBE_TRACKS の受理」と `docs/HIGH_LEVEL_API.md` のトークン付与の説明に、結果 PUBLISH には配信者自身のトークンを載せ、SUBSCRIBE_TRACKS のトークンはコピーしないことと、トークンを持つ生存中の Publisher がない場合は付けないこと (元の PUBLISH にトークンを指定していない場合を含む) を明記する。
  `src/session/publishedTracks.ts` と `src/session/requests.ts` のコメントも同じ内容に合わせる。
- 実リレーの E2E で、認可トークンが設定された接続を使い、SUBSCRIBE_TRACKS だけを送る購読者が結果 PUBLISH 経由で映像 Object を受信できることを確認する。トークンのない環境では skip として記録し、暗黙の成功にしない。この経路では、`tests/e2e/main.ts` の `startTracksSubscriber` が高レベル API と同じく SETUP のトークンを `subscribeTracks` に渡す必要がある。
- `vp check`、`vp test run`、`tsc --noEmit` が通る。

## 解決方法

結果 PUBLISH に、その Track を公開した配信者の AUTHORIZATION_TOKEN を載せるようにした。SUBSCRIBE_TRACKS に載っていたトークンはコピーしない。

- `src/session/types.ts` の `PublishedTrackState` に `publisherAuthorizationTokens` を追加し、Publisher ごとに元の PUBLISH のトークンを保持するようにした。
- `src/session/publishedTracks.ts` の `publishedTracksRegisterPublisher` でトークンを受け取り、DELETE を除いてコピーを保持した。Publisher の終了・PUBLISH 失敗・peer cancel 時に削除し、結果 PUBLISH では生存中の最後に登録されたトークンを持つ Publisher のトークンを選ぶ。トークンを持つ生存中の Publisher がなければ載せない。
- `src/session/requests.ts` に結果 PUBLISH 用の正規化を追加し、SETUP の Alias を既存の正規化で処理した後に DELETE を落とし、残った REGISTER を USE_VALUE に変換するようにした。
- `src/session/publicTypes.ts`、`docs/LOW_LEVEL_API.md`、`docs/HIGH_LEVEL_API.md` とコードコメントを更新した。
- `src/session/publishedTracks.test.ts` に、トークン A/B の分離、REGISTER の USE_VALUE 変換、複数 Publisher のトークン選択と終了後のフォールバック、SETUP Alias の登録成功・失敗・DELETE 後、DELETE を載せないこと、保持値がアプリの書き換えの影響を受けないことを確認するテストを追加した。
- `tests/e2e/main.ts` の `startTracksSubscriber` が SETUP のトークンを `subscribeTracks` に渡すようにし、`tests/e2e/relay/subscribe-tracks.spec.ts` に認可トークン付きの 2 台のリレーで結果 PUBLISH 経由の映像 Object を受信するテストを追加した。認可トークンが設定されていない環境では skip する。
- `vp check`、`vp run typecheck`、`vp test run` が通ることを確認した。実リレー E2E は手元に接続先と認可トークンがないため実行せず、CI で実行する。
- `CHANGES.md` は `CODEBASE.md` の MOQT RFC ドラフト中の特別ルールに従い更新していない。
