import { test, assert } from "vite-plus/test";
import { C4M } from "moqt-js";
import {
  decodeC4mTokenInfo,
  extractC4mBase64,
  extractC4mTrackNames,
  maskC4mValue,
  removeC4mParameter,
} from "./c4m";
import {
  buildCat,
  buildCatWithClaimLabels,
  buildCatWithClaims,
  buildCatWithTrackNames,
  buildCatWithoutMoqtClaim,
} from "./c4mTestSupport";

// draft-ietf-moq-msf-02 §11.1.1 の `cat` の例 (パディング省略の Base64)
const C4M_EXAMPLE = "gqhkYWxnIGVzaGFyqGR0eXBNhdZ9hdWQAY3VybGZlbWlzcwZleWV2aW5uZWlhdGVwQWNyZW5lY";

const TEXT_ENCODER = new TextEncoder();

// MSF URL 全体 (`#` 以降に msf fragment) から `cat` の値を取り出せることを確認する。
test("extractC4mBase64: MSF URL 全体から cat の値を取り出す", () => {
  const url = `moqt://example.com/moqt#msf:room-123--catalog&cat=${C4M_EXAMPLE}`;

  assert.equal(extractC4mBase64(url), C4M_EXAMPLE);
});

// URI Fragment 欄への貼り付けを想定し、`msf:` から始まる fragment 単体でも取り出せることを確認する。
test("extractC4mBase64: msf fragment 単体から cat の値を取り出す", () => {
  const fragment = `msf:room-123--catalog&cat=${C4M_EXAMPLE}`;

  assert.equal(extractC4mBase64(fragment), C4M_EXAMPLE);
});

// `#` が無い URL は fragment を持たないため対象外になる。
test("extractC4mBase64: fragment が無い入力では undefined を返す", () => {
  assert.equal(extractC4mBase64("moqt://example.com/moqt"), undefined);
});

// msf 以外の fragment type では `cat` は予約 parameter ではないため対象外になる。
test("extractC4mBase64: msf 以外の fragment では undefined を返す", () => {
  assert.equal(
    extractC4mBase64(`moqt://example.com/moqt#track:video&cat=${C4M_EXAMPLE}`),
    undefined,
  );
});

// `cat` を持たない msf fragment では undefined になる。
test("extractC4mBase64: cat が無い場合は undefined を返す", () => {
  assert.equal(
    extractC4mBase64("moqt://example.com/moqt#msf:room-123--catalog&connection=wt"),
    undefined,
  );
});

// `cat` は parameter 部にのみ現れる。track-identifier 内の `cat=` は parameter ではないため無視する。
test("extractC4mBase64: track-identifier 内の cat= は parameter として扱わない", () => {
  assert.equal(extractC4mBase64(`msf:cat=${C4M_EXAMPLE}--catalog&cat=QUFB`), "QUFB");
});

// 複数 parameter の中にある `cat` を取り出せることを確認する。
test("extractC4mBase64: 他の parameter と並んでいても cat を取り出す", () => {
  const fragment = `msf:room-123--catalog&connection=wt&cat=${C4M_EXAMPLE}&location-range=1.0`;

  assert.equal(extractC4mBase64(fragment), C4M_EXAMPLE);
});

// 同一 key が複数ある場合は最初の `cat` を返す (仕様の union 解釈は range のみ)。
test("extractC4mBase64: cat が複数ある場合は最初の値を返す", () => {
  const first = "QUFB";
  const second = "QkJC";

  assert.equal(extractC4mBase64(`msf:room-123--catalog&cat=${first}&cat=${second}`), first);
});

// Base64 として復号できない値は cat として扱わない (入力途中で例外を投げない)。
test("extractC4mBase64: 不正な Base64 の cat は undefined を返す", () => {
  assert.equal(extractC4mBase64("msf:room-123--catalog&cat=not base64!!"), undefined);
});

// atob は HTML の forgiving-base64 として ASCII 空白を取り除くため、空白だけの値や
// 途中に空白を含む値も「復号できる」ように見える。`cat` の値は Base64 の文字だけで
// 書かれている必要があるため、これらは cat として扱わない。
test("extractC4mBase64: 空白を含む cat の値は undefined を返す", () => {
  assert.equal(extractC4mBase64("msf:room-123--catalog&cat= "), undefined);
  assert.equal(extractC4mBase64("msf:room-123--catalog&cat=QU FB"), undefined);
  assert.equal(extractC4mBase64(`msf:room-123--catalog&cat= ${C4M_EXAMPLE}`), undefined);
});

// 値が空の `cat` はトークンとして扱わない。
test("extractC4mBase64: cat の値が空の場合は undefined を返す", () => {
  assert.equal(extractC4mBase64("msf:room-123--catalog&cat="), undefined);
});

// `=` を含まない parameter は key=value 形式ではないため読み飛ばす。
test("extractC4mBase64: = を含まない parameter は読み飛ばす", () => {
  assert.equal(extractC4mBase64(`msf:room-123--catalog&ignored&cat=${C4M_EXAMPLE}`), C4M_EXAMPLE);
});

// 伏せ字は URL 全体の `cat` を潰す。接続に使う値 (signal) は変えず、テキストへ出すときだけ通す。
test("maskC4mValue: URL 全体の cat の値を伏せ字にする", () => {
  const url = `moqt://example.com/moqt#msf:room-123--catalog&cat=${C4M_EXAMPLE}`;

  assert.equal(maskC4mValue(url), "moqt://example.com/moqt#msf:room-123--catalog&cat=<redacted>");
});

// fragment 欄への貼り付けも同じ関数で扱える。
test("maskC4mValue: fragment 単体の cat の値を伏せ字にする", () => {
  assert.equal(
    maskC4mValue(`msf:room-123--catalog&cat=${C4M_EXAMPLE}`),
    "msf:room-123--catalog&cat=<redacted>",
  );
});

// 伏せ字は `cat=` の部分一致で潰すため、`cat` で終わる名前の parameter も伏せ字になる
// (トークンを出さない側へ倒す意図した挙動)。prop テストの parameter 名の生成はこの前提に
// 合わせ、`cat` で終わる名前を作らない。
test("maskC4mValue: cat で終わる名前の parameter も伏せ字にする", () => {
  assert.equal(
    maskC4mValue(`msf:room-123--catalog&xcat=${C4M_EXAMPLE}&cat=${C4M_EXAMPLE}`),
    "msf:room-123--catalog&xcat=<redacted>&cat=<redacted>",
  );
});

// extractC4mBase64 は最初の cat しか見ないが、伏せ字は出現をすべて潰す。
test("maskC4mValue: cat が複数あってもすべて伏せ字にする", () => {
  assert.equal(
    maskC4mValue("msf:room-123--catalog&cat=QUFB&cat=QkJC"),
    "msf:room-123--catalog&cat=<redacted>&cat=<redacted>",
  );
});

// cat を持たない入力は変えない。prop テストの入力は必ず cat を含むため、
// この経路 (置換対象が無いこと) はここで固定する。
test("maskC4mValue: cat が無い入力はそのまま返す", () => {
  assert.equal(
    maskC4mValue("moqt://example.com/moqt#msf:room-123--catalog&connection=wt"),
    "moqt://example.com/moqt#msf:room-123--catalog&connection=wt",
  );
  assert.equal(maskC4mValue(""), "");
});

// 実際の URL に載る `cat` の値は base64url (RFC 4648 Section 5、パディング省略) で発行される
// ことがある (draft-ietf-moq-c4m-02 付録 A のテストベクタも base64url)。
// 標準 Base64 と同じく取り出せることを、base64url 固有の文字 (- と _) を含む値で固定する。
test("extractC4mBase64: base64url の cat の値を取り出す", () => {
  // 0xfb 0xff 0xbf の base64url は "-_-_"。atob では復号できない文字を含む
  assert.equal(extractC4mBase64("msf:room-123--catalog&cat=-_-_"), "-_-_");
});

// 発行した CAT を base64url にした `cat` の値も取り出せる (URL に載る実際の形)。
test("extractC4mBase64: 発行した CAT の base64url を取り出す", async () => {
  const base64Url = await buildCatWithTrackNames(["catalog"]);

  assert.equal(
    extractC4mBase64(`moqt://example.com/moqt#msf:15551-spam--catalog&cat=${base64Url}`),
    base64Url,
  );
});

// moqt クレームの exact な track match から track name を取り出す。
// devtools は audio / video の欄へ反映するため、取り出す順序はスコープの順に従う。
test("extractC4mTrackNames: exact な track name をスコープの順に取り出す", async () => {
  const base64 = await buildCatWithTrackNames(["catalog", "audio", "video", "events"]);

  assert.deepEqual(extractC4mTrackNames(base64), ["catalog", "audio", "video", "events"]);
});

// prefix / suffix の track match は 1 つの名前を表さないため取り出さない。
test("extractC4mTrackNames: prefix / suffix の track match は取り出さない", async () => {
  const scope = C4M.createMoqtScope(["Subscribe"]);
  scope.namespace.push(C4M.namespaceMatchValue(C4M.exactMatch(TEXT_ENCODER.encode("15551"))));
  scope.track = C4M.prefixMatch(TEXT_ENCODER.encode("vid"));
  const base64 = await buildCat([scope]);

  assert.deepEqual(extractC4mTrackNames(base64), []);
});

// track match を持たないスコープ (すべての track にマッチする) からも名前は取り出さない。
test("extractC4mTrackNames: track match の無いスコープからは取り出さない", async () => {
  const scope = C4M.createMoqtScope(["Setup"]);
  const base64 = await buildCat([scope]);

  assert.deepEqual(extractC4mTrackNames(base64), []);
});

// moqt クレームを持たないトークンからは track name を取り出せない。
test("extractC4mTrackNames: moqt クレームが無いトークンでは空配列を返す", async () => {
  const base64 = await buildCatWithoutMoqtClaim();

  assert.deepEqual(extractC4mTrackNames(base64), []);
});

// Base64 として復号できない値と、CAT としてデコードできない値では空配列を返す
// (入力途中で例外を投げない)。
test("extractC4mTrackNames: 復号できない値では空配列を返す", () => {
  assert.deepEqual(extractC4mTrackNames("not base64!!"), []);
  assert.deepEqual(extractC4mTrackNames("QUFB"), []);
  assert.deepEqual(extractC4mTrackNames(""), []);
});

// --- decodeC4mTokenInfo ---

// デコード結果は画面に出すため、形式 / alg / 主要なクレーム / スコープ / track name を
// 表示用の文字列で取り出す (署名検証はしない)
test("decodeC4mTokenInfo: クレームとスコープを表示用に取り出す", async () => {
  const claims = C4M.createCatClaims();
  claims.issuer = "https://auth.example.com";
  claims.audience.push("https://relay.example.com", "https://other.example.com");
  claims.expiration = 1700086400;
  claims.notBefore = 1700000000;
  claims.issuedAt = 1700043200;
  const scope = C4M.createMoqtScope(["Subscribe", "Publish"]);
  scope.namespace.push(C4M.namespaceMatchValue(C4M.exactMatch(TEXT_ENCODER.encode("15551"))));
  scope.namespace.push(C4M.namespaceMatchValue(C4M.prefixMatch(TEXT_ENCODER.encode("spam"))));
  scope.namespace.push(C4M.namespaceMatchEnd());
  scope.track = C4M.exactMatch(TEXT_ENCODER.encode("audio"));
  claims.moqt = { scopes: [scope] };
  const base64 = await buildCatWithClaims(claims);

  const info = decodeC4mTokenInfo(base64);

  assert.isDefined(info);
  // HMAC のトークンは COSE_Mac0 (draft-ietf-moq-c4m-02 §8.2.1 の Token Type 0x01)
  assert.equal(info?.format, "coseMac0");
  assert.equal(info?.algorithm, "HmacSha256");
  assert.equal(info?.issuer, "https://auth.example.com");
  assert.equal(info?.audience, "https://relay.example.com, https://other.example.com");
  assert.equal(info?.expiration, "2023-11-15T22:13:20.000Z (1700086400)");
  assert.equal(info?.notBefore, "2023-11-14T22:13:20.000Z (1700000000)");
  assert.equal(info?.issuedAt, "2023-11-15T10:13:20.000Z (1700043200)");
  assert.deepEqual(info?.scopes, [
    { actions: ["SUBSCRIBE", "PUBLISH"], namespace: "15551, prefix:spam, end", track: "audio" },
  ]);
  assert.deepEqual(info?.trackNames, ["audio"]);
});

// `moqt` クレームの claim key は IANA 未割当で peer ごとに異なる。付録 A の preset で
// 解釈できない場合も、解釈しなかった claim から `moqt` クレームの形を見つけて表示する
test("decodeC4mTokenInfo: 付録 A と異なる claim key の moqt クレームも raw から見つける", async () => {
  const claims = C4M.createCatClaims();
  claims.issuer = "https://auth.example.com";
  const scope = C4M.createMoqtScope(["Setup", "Publish"]);
  scope.namespace.push(C4M.namespaceMatchValue(C4M.exactMatch(TEXT_ENCODER.encode("15551"))));
  scope.namespace.push(C4M.namespaceMatchEnd());
  scope.track = C4M.exactMatch(TEXT_ENCODER.encode("video"));
  claims.moqt = { scopes: [scope] };
  const base64 = await buildCatWithClaimLabels(claims, { moqt: 999, moqtReval: 1000 });

  const info = decodeC4mTokenInfo(base64);

  // 付録 A の preset では解釈できないが、raw の claim から見つけてスコープを出す
  assert.equal(info?.claimLabels.moqt, C4M.C4M_DRAFT_02_EXAMPLE_CLAIM_LABELS.moqt);
  assert.equal(info?.moqtClaimLabel, 999);
  assert.isTrue(info?.moqtClaimFromRaw);
  assert.deepEqual(info?.scopes, [
    { actions: ["SETUP", "PUBLISH"], namespace: "15551, end", track: "video" },
  ]);
  assert.deepEqual(info?.trackNames, ["video"]);
  // 解釈しなかった claim の key も表示できる
  assert.deepEqual(info?.rawClaimKeys, ["999"]);
});

// クレームを持たないトークンではクレームが undefined になり、スコープも空になる
test("decodeC4mTokenInfo: クレームが無いトークンでも形式だけを取り出せる", async () => {
  const base64 = await buildCatWithClaims(C4M.createCatClaims());

  const info = decodeC4mTokenInfo(base64);

  assert.isDefined(info);
  assert.equal(info?.format, "coseMac0");
  assert.isUndefined(info?.issuer);
  assert.isUndefined(info?.audience);
  assert.isUndefined(info?.expiration);
  assert.deepEqual(info?.scopes, []);
  assert.deepEqual(info?.trackNames, []);
});

// track の無いスコープは "any"、namespace の無いスコープは "-" として出す。
// SETUP の表示名は draft-ietf-moq-transport-23 の 1 つの SETUP メッセージに合わせる
test("decodeC4mTokenInfo: track と namespace の無いスコープを any / - で出す", async () => {
  const scope = C4M.createMoqtScope(["Setup"]);
  const base64 = await buildCat([scope]);

  const info = decodeC4mTokenInfo(base64);

  assert.deepEqual(info?.scopes, [{ actions: ["SETUP"], namespace: "-", track: "any" }]);
});

// prefix / suffix の track match は名前を 1 つに定めないため trackNames に含めない
test("decodeC4mTokenInfo: prefix の track match は trackNames に含めない", async () => {
  const scope = C4M.createMoqtScope(["Publish"]);
  scope.namespace.push(C4M.namespaceMatchValue(C4M.exactMatch(TEXT_ENCODER.encode("15551"))));
  scope.track = C4M.suffixMatch(TEXT_ENCODER.encode("audio"));
  const base64 = await buildCat([scope]);

  const info = decodeC4mTokenInfo(base64);

  assert.deepEqual(info?.scopes, [
    { actions: ["PUBLISH"], namespace: "15551", track: "suffix:audio" },
  ]);
  assert.deepEqual(info?.trackNames, []);
});

// 復号できない値では undefined を返す (入力途中で例外を投げない)
test("decodeC4mTokenInfo: 復号できない値では undefined を返す", () => {
  assert.isUndefined(decodeC4mTokenInfo("not base64!!"));
  assert.isUndefined(decodeC4mTokenInfo("QUFB"));
  assert.isUndefined(decodeC4mTokenInfo(""));
});

// --- removeC4mParameter ---
// moqt-js の connect() は MOQT URI の msf fragment の `cat` を SETUP の Authorization Token として
// 送るため、画面で取り込みを解除したら URL からも `cat` を取り除く必要がある。

// URL 全体から `cat` を取り除き、track-identifier と他の parameter は残す。
test("removeC4mParameter: URL 全体から cat を取り除く", () => {
  const url = `moqt://example.com/moqt#msf:room-123--catalog&connection=wt&cat=${C4M_EXAMPLE}&location-range=1.0`;

  assert.equal(
    removeC4mParameter(url),
    "moqt://example.com/moqt#msf:room-123--catalog&connection=wt&location-range=1.0",
  );
});

// URI Fragment 欄へ貼り付けた fragment 単体でも同じように取り除ける。
test("removeC4mParameter: msf fragment 単体から cat を取り除く", () => {
  assert.equal(
    removeC4mParameter(`msf:room-123--catalog&cat=${C4M_EXAMPLE}`),
    "msf:room-123--catalog",
  );
});

// 同じ parameter が複数ある場合もすべて取り除く (1 つでも残ると URL から送信されてしまう)。
test("removeC4mParameter: 複数の cat をすべて取り除く", () => {
  assert.equal(
    removeC4mParameter(`msf:room-123--catalog&cat=${C4M_EXAMPLE}&cat=QUFB`),
    "msf:room-123--catalog",
  );
});

// `cat` を持たない入力は変更しない。fragment の無い URL、msf 以外の fragment、`cat` の無い msf fragment。
test("removeC4mParameter: cat を持たない入力はそのまま返す", () => {
  assert.equal(removeC4mParameter("moqt://example.com/moqt"), "moqt://example.com/moqt");
  assert.equal(
    removeC4mParameter(`moqt://example.com/moqt#track:video&cat=${C4M_EXAMPLE}`),
    `moqt://example.com/moqt#track:video&cat=${C4M_EXAMPLE}`,
  );
  assert.equal(
    removeC4mParameter("msf:room-123--catalog&connection=wt"),
    "msf:room-123--catalog&connection=wt",
  );
  assert.equal(removeC4mParameter(""), "");
});

// `cat` は parameter 部にのみ現れる。track-identifier 内の `cat=` は取り除かない。
test("removeC4mParameter: track-identifier 内の cat= は取り除かない", () => {
  assert.equal(
    removeC4mParameter(`msf:cat=${C4M_EXAMPLE}--catalog&cat=QUFB&connection=wt`),
    `msf:cat=${C4M_EXAMPLE}--catalog&connection=wt`,
  );
});

// 取り除いた結果からも `cat` の値を取り出せないことを確かめる (解除の往復)。
test("removeC4mParameter: 取り除いた結果から cat の値を取り出せない", () => {
  const removed = removeC4mParameter(
    `moqt://example.com/moqt#msf:room-123--catalog&cat=${C4M_EXAMPLE}`,
  );

  assert.equal(removed, "moqt://example.com/moqt#msf:room-123--catalog");
  assert.equal(extractC4mBase64(removed), undefined);
});
