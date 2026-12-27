/**
 * JWK (RFC 7517) と JWK サムプリント (RFC 7638) のテスト
 */

import { test, assert } from "vite-plus/test";
import {
  type Jwk,
  canonicalJwkJson,
  coseKeyToJwk,
  decodeJwk,
  encodeJwk,
  jwkThumbprintSha256,
  jwkToCoseKey,
} from "./jwk";
import {
  ec2Key,
  ec2KeyWithPrivateKey,
  ed25519Key,
  ed25519KeyWithPrivateKey,
  mlDsaKey,
  mlDsaKeyWithPrivateKey,
  symmetricKey,
} from "./crypto";
import { algorithmJoseName } from "./cose";
import { WebCrypto } from "./webcrypto";
import { encodeBase64Url } from "./base64url";
import { assertJwkError, decodeHex, encodeHex } from "./testSupport";
import {
  DPOP_VECTORS,
  ES256_PRIVATE_KEY_HEX,
  ES256_PUBLIC_KEY_X_HEX,
  ES256_PUBLIC_KEY_Y_HEX,
} from "./testVectors";
import { RFC9964_JOSE_VECTORS } from "./rfc9964TestVectors";

const cryptoImpl = new WebCrypto();

/** 付録 A.4 の dpop_es256_real_binding が使う JWK (draft 原文のまま) */
const DPOP_JWK_JSON =
  '{"crv":"P-256","kty":"EC","x":"YP7UuiVanTHJYet0xjVtaMBJuJI7Yfps5mliLmDyn7Y","y":"eQP-EAi4vJmkGunpVii8ZPLxsgwtfp9Rd6PClNRGIpk"}';

/** 付録 A.1 の ES256 公開鍵を JWK にする */
function es256PublicJwk(): Extract<Jwk, { kty: "EC" }> {
  return {
    kty: "EC",
    crv: "P-256",
    x: encodeBase64Url(decodeHex(ES256_PUBLIC_KEY_X_HEX)),
    y: encodeBase64Url(decodeHex(ES256_PUBLIC_KEY_Y_HEX)),
    d: undefined,
  };
}

/** RFC 8032 Section 7.1 のテストベクタ 1 の Ed25519 公開鍵 */
const ED25519_PUBLIC_KEY_HEX = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";

/** RFC 8032 Section 7.1 のテストベクタ 1 の Ed25519 秘密鍵 (種) */
const ED25519_PRIVATE_KEY_HEX = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";

test("付録 A.4 の JWK をデコードし、正規化 JSON がベクタと一致する", () => {
  const jwk = decodeJwk(DPOP_JWK_JSON);
  assert.equal(jwk.kty, "EC");
  assert.equal(canonicalJwkJson(jwk), DPOP_JWK_JSON);
  // 公開鍵の x / y は付録 A.1 の ES256 公開鍵と一致する
  assert.deepEqual(jwkToCoseKey(jwk), es256PublicJwkToCoseKey());
});

/** 付録 A.1 の ES256 公開鍵の CoseKey */
function es256PublicJwkToCoseKey() {
  return ec2Key("P256", decodeHex(ES256_PUBLIC_KEY_X_HEX), decodeHex(ES256_PUBLIC_KEY_Y_HEX));
}

test("JWK サムプリントが付録 A.4 の cnf_jkt と一致する", async () => {
  const vector = DPOP_VECTORS.find((entry) => entry.id === "dpop_es256_real_binding");
  assert.ok(vector !== undefined);
  const thumbprint = await jwkThumbprintSha256(cryptoImpl, decodeJwk(DPOP_JWK_JSON));
  assert.equal(encodeHex(thumbprint), vector.cnfJktHex);
  // 秘密鍵のメンバーがあってもサムプリントは変わらない (RFC 7638 Section 3.2.1)
  const privateJwk: Jwk = {
    ...es256PublicJwk(),
    d: encodeBase64Url(decodeHex(ES256_PRIVATE_KEY_HEX)),
  };
  assert.deepEqual(canonicalJwkJson(privateJwk), DPOP_JWK_JSON);
  assert.equal(encodeHex(await jwkThumbprintSha256(cryptoImpl, privateJwk)), vector.cnfJktHex);
});

test("JWK のエンコードとデコードを往復できる", () => {
  const publicJwk = es256PublicJwk();
  assert.deepEqual(decodeJwk(encodeJwk(publicJwk)), publicJwk);
  const privateJwk: Jwk = {
    ...publicJwk,
    d: encodeBase64Url(decodeHex(ES256_PRIVATE_KEY_HEX)),
  };
  assert.deepEqual(decodeJwk(encodeJwk(privateJwk)), privateJwk);
});

test("encodeJwk は base64url メンバーをパディングなしに正規化する", () => {
  // RFC 7515 Section 2 の base64url はパディングを付けない。直接組み立てた JWK と
  // decodeJwk を介して読み込んだ JWK のどちらでも、符号化時に同じパディングなしの
  // メンバーを出力し、kty / crv / alg は変換しない
  const cases: Array<{ padded: Jwk; normalized: Jwk; paddedJson: string; expected: string }> = [
    {
      padded: { kty: "EC", crv: "P-256", x: "Zg==", y: "Zm8=", d: "Zm8=" },
      normalized: { kty: "EC", crv: "P-256", x: "Zg", y: "Zm8", d: "Zm8" },
      paddedJson: '{"kty":"EC","crv":"P-256","x":"Zg==","y":"Zm8=","d":"Zm8="}',
      expected: '{"kty":"EC","crv":"P-256","x":"Zg","y":"Zm8","d":"Zm8"}',
    },
    {
      padded: { kty: "OKP", crv: "Ed25519", x: "Zg==", d: "Zm8=" },
      normalized: { kty: "OKP", crv: "Ed25519", x: "Zg", d: "Zm8" },
      paddedJson: '{"kty":"OKP","crv":"Ed25519","x":"Zg==","d":"Zm8="}',
      expected: '{"kty":"OKP","crv":"Ed25519","x":"Zg","d":"Zm8"}',
    },
    {
      padded: { kty: "AKP", alg: "ML-DSA-65", pub: "Zg==", priv: "Zm8=" },
      normalized: { kty: "AKP", alg: "ML-DSA-65", pub: "Zg", priv: "Zm8" },
      paddedJson: '{"kty":"AKP","alg":"ML-DSA-65","pub":"Zg==","priv":"Zm8="}',
      expected: '{"kty":"AKP","alg":"ML-DSA-65","pub":"Zg","priv":"Zm8"}',
    },
    {
      padded: { kty: "oct", k: "Zg==" },
      normalized: { kty: "oct", k: "Zg" },
      paddedJson: '{"kty":"oct","k":"Zg=="}',
      expected: '{"kty":"oct","k":"Zg"}',
    },
  ];
  for (const { padded, normalized, paddedJson, expected } of cases) {
    // パディングの有無にかかわらず、同じバイト列の JWK から同じ出力になる
    assert.equal(encodeJwk(padded), expected, `パディング付き JWK の出力が異なる: ${padded.kty}`);
    assert.equal(
      encodeJwk(normalized),
      expected,
      `パディングなし JWK の出力が異なる: ${normalized.kty}`,
    );
    // decodeJwk を介した入力も同じ出力になる
    assert.equal(
      encodeJwk(decodeJwk(paddedJson)),
      expected,
      `decodeJwk 経由の出力が異なる: ${padded.kty}`,
    );
    // 正規化した出力を読み直すと、パディングなしのメンバーへ戻る
    assert.deepEqual(
      decodeJwk(expected),
      normalized,
      `正規化した JWK を読み戻せない: ${padded.kty}`,
    );
  }
});

test("encodeJwk は任意メンバーを未指定なら出力しない", () => {
  // d / priv が undefined のときは、正規化の後もメンバー自体を出力しない
  const cases: Array<{ jwk: Jwk; expected: string }> = [
    {
      jwk: { kty: "EC", crv: "P-256", x: "Zg==", y: "Zm8=", d: undefined },
      expected: '{"kty":"EC","crv":"P-256","x":"Zg","y":"Zm8"}',
    },
    {
      jwk: { kty: "OKP", crv: "Ed25519", x: "Zg==", d: undefined },
      expected: '{"kty":"OKP","crv":"Ed25519","x":"Zg"}',
    },
    {
      jwk: { kty: "AKP", alg: "ML-DSA-65", pub: "Zg==", priv: undefined },
      expected: '{"kty":"AKP","alg":"ML-DSA-65","pub":"Zg"}',
    },
  ];
  for (const { jwk, expected } of cases) {
    assert.equal(encodeJwk(jwk), expected, `任意メンバーの出力が異なる: ${jwk.kty}`);
  }
});

test("encodeJwk は復号できない base64url メンバーを拒否する", () => {
  // decodeJwk は文字列をそのまま受理し、encodeJwk が正規化の段階で invalidBase64 にする
  const invalid: Jwk[] = [
    { kty: "EC", crv: "P-256", x: "!!", y: "AA", d: undefined },
    { kty: "EC", crv: "P-256", x: "AA", y: "!!", d: undefined },
    { kty: "EC", crv: "P-256", x: "AA", y: "AA", d: "!!" },
    { kty: "OKP", crv: "Ed25519", x: "!!", d: undefined },
    { kty: "OKP", crv: "Ed25519", x: "AA", d: "!!" },
    { kty: "AKP", alg: "ML-DSA-65", pub: "!!", priv: undefined },
    { kty: "AKP", alg: "ML-DSA-65", pub: "AA", priv: "!!" },
    { kty: "oct", k: "!!" },
    // アルファベット外の文字だけでなく、長さやパディングが不正な値も同じ経路で拒否する
    { kty: "oct", k: "A" },
    { kty: "oct", k: "Zg=" },
  ];
  for (const jwk of invalid) {
    assertJwkError(() => encodeJwk(jwk), "invalidBase64");
  }
  // decodeJwk を介した値でも符号化時に拒否する
  const decoded = decodeJwk('{"kty":"oct","k":"!!"}');
  assertJwkError(() => encodeJwk(decoded), "invalidBase64");
});

test("encodeJwk と canonicalJwkJson の invalidBase64 エラーはメンバー名を含む", () => {
  // どのメンバーが原因か呼び出し側で判別できるよう、decodeField と同じく detail に
  // メンバー名を含める
  const ecError = assertJwkError(
    () => encodeJwk({ kty: "EC", crv: "P-256", x: "AA", y: "!!", d: undefined }),
    "invalidBase64",
  );
  assert.equal(ecError.detail, "y: invalid base64 character: !");
  const akpError = assertJwkError(
    () => encodeJwk({ kty: "AKP", alg: "ML-DSA-65", pub: "AA", priv: "!!" }),
    "invalidBase64",
  );
  assert.equal(akpError.detail, "priv: invalid base64 character: !");
  // canonicalJwkJson も同じくメンバー名を含める
  const canonicalError = assertJwkError(
    () => canonicalJwkJson({ kty: "oct", k: "!!" }),
    "invalidBase64",
  );
  assert.equal(canonicalError.detail, "k: invalid base64 character: !");
  const canonicalEcXError = assertJwkError(
    () => canonicalJwkJson({ kty: "EC", crv: "P-256", x: "!!", y: "AA", d: undefined }),
    "invalidBase64",
  );
  assert.equal(canonicalEcXError.detail, "x: invalid base64 character: !");
  const canonicalEcYError = assertJwkError(
    () => canonicalJwkJson({ kty: "EC", crv: "P-256", x: "AA", y: "!!", d: undefined }),
    "invalidBase64",
  );
  assert.equal(canonicalEcYError.detail, "y: invalid base64 character: !");
  const canonicalOkpError = assertJwkError(
    () => canonicalJwkJson({ kty: "OKP", crv: "Ed25519", x: "!!", d: undefined }),
    "invalidBase64",
  );
  assert.equal(canonicalOkpError.detail, "x: invalid base64 character: !");
  const canonicalAkpError = assertJwkError(
    () => canonicalJwkJson({ kty: "AKP", alg: "ML-DSA-65", pub: "!!", priv: undefined }),
    "invalidBase64",
  );
  assert.equal(canonicalAkpError.detail, "pub: invalid base64 character: !");
});

test("decodeJwk はパディング付きの base64url メンバーをそのまま保持する", () => {
  // 入力の受理範囲を狭めず、正規化は encodeJwk で行う
  assert.deepEqual(decodeJwk('{"kty":"oct","k":"Zg=="}'), { kty: "oct", k: "Zg==" });
  assert.deepEqual(decodeJwk('{"kty":"EC","crv":"P-256","x":"Zg==","y":"Zm8="}'), {
    kty: "EC",
    crv: "P-256",
    x: "Zg==",
    y: "Zm8=",
    d: undefined,
  });
});

test("秘密鍵付き EC JWK を CoseKey へ変換できる", () => {
  const privateJwk: Jwk = {
    ...es256PublicJwk(),
    d: encodeBase64Url(decodeHex(ES256_PRIVATE_KEY_HEX)),
  };
  const key = jwkToCoseKey(privateJwk);
  assert.deepEqual(
    key,
    ec2KeyWithPrivateKey(
      "P256",
      decodeHex(ES256_PUBLIC_KEY_X_HEX),
      decodeHex(ES256_PUBLIC_KEY_Y_HEX),
      decodeHex(ES256_PRIVATE_KEY_HEX),
    ),
  );
  // CoseKey から JWK へ戻せる
  assert.deepEqual(coseKeyToJwk(key), privateJwk);
});

test("Ed25519 の JWK を往復できる", () => {
  const publicJwk: Extract<Jwk, { kty: "OKP" }> = {
    kty: "OKP",
    crv: "Ed25519",
    x: encodeBase64Url(decodeHex(ED25519_PUBLIC_KEY_HEX)),
    d: undefined,
  };
  assert.deepEqual(jwkToCoseKey(publicJwk), ed25519Key(decodeHex(ED25519_PUBLIC_KEY_HEX)));
  assert.deepEqual(coseKeyToJwk(jwkToCoseKey(publicJwk)), publicJwk);
  assert.equal(canonicalJwkJson(publicJwk), `{"crv":"Ed25519","kty":"OKP","x":"${publicJwk.x}"}`);

  const privateJwk: Jwk = {
    ...publicJwk,
    d: encodeBase64Url(decodeHex(ED25519_PRIVATE_KEY_HEX)),
  };
  assert.deepEqual(
    jwkToCoseKey(privateJwk),
    ed25519KeyWithPrivateKey(decodeHex(ED25519_PUBLIC_KEY_HEX), decodeHex(ED25519_PRIVATE_KEY_HEX)),
  );
  assert.deepEqual(coseKeyToJwk(jwkToCoseKey(privateJwk)), privateJwk);
});

test("oct の JWK を往復できる", () => {
  const jwk: Jwk = { kty: "oct", k: encodeBase64Url(new Uint8Array([1, 2, 3])) };
  assert.deepEqual(jwkToCoseKey(jwk), symmetricKey(new Uint8Array([1, 2, 3])));
  assert.deepEqual(coseKeyToJwk(symmetricKey(new Uint8Array([1, 2, 3]))), jwk);
  assert.equal(canonicalJwkJson(jwk), `{"k":"${jwk.k}","kty":"oct"}`);
});

test("正規化 JSON はパディングを除去する", () => {
  // "Zm9v" はパディング不要だが、"Zg==" は "Zg" に正規化される
  const jwk: Jwk = {
    kty: "oct",
    k: "Zg==",
  };
  assert.equal(canonicalJwkJson(jwk), '{"k":"Zg","kty":"oct"}');
  // パディング付きでも CoseKey へ変換できる
  assert.deepEqual(jwkToCoseKey(jwk), symmetricKey(new TextEncoder().encode("f")));
});

test("不正な JWK を拒否する", () => {
  assertJwkError(() => decodeJwk("not json"), "invalidJson");
  assertJwkError(() => decodeJwk("[1,2,3]"), "unexpectedType");
  assertJwkError(() => decodeJwk('{"crv":"P-256"}'), "unexpectedType");
  assertJwkError(() => decodeJwk('{"kty":"RSA","n":"AQAB","e":"AQAB"}'), "unsupportedKeyType");
  // decodeJwk は曲線と base64url を検証せず、CoseKey への変換時に検証する
  assertJwkError(
    () => jwkToCoseKey(decodeJwk('{"kty":"EC","crv":"secp256k1","x":"AA","y":"AA"}')),
    "unsupportedCurve",
  );
  assertJwkError(
    () => jwkToCoseKey(decodeJwk('{"kty":"EC","crv":"P-256","x":"***","y":"AA"}')),
    "invalidBase64",
  );
  assertJwkError(
    () => jwkToCoseKey(decodeJwk('{"kty":"OKP","crv":"X25519","x":"AA"}')),
    "unsupportedCurve",
  );
});

test("型が文字列でない JWK のメンバーを拒否する", () => {
  assertJwkError(() => decodeJwk('{"kty":1}'), "unexpectedType");
  assertJwkError(() => decodeJwk('{"kty":"EC","crv":"P-256","x":1,"y":"AA"}'), "unexpectedType");
  assertJwkError(
    () => decodeJwk('{"kty":"EC","crv":"P-256","x":"AA","y":"AA","d":1}'),
    "unexpectedType",
  );
});

test("正規化できないメンバーを持つ JWK を拒否する", () => {
  // 正規化 JSON (RFC 7638 Section 3.2) は x / y / k を base64url として復号して
  // 詰め直すため、復号できないメンバーは invalidBase64 になる
  const invalidEc: Jwk = { kty: "EC", crv: "P-256", x: "!!", y: "AA", d: undefined };
  assertJwkError(() => canonicalJwkJson(invalidEc), "invalidBase64");
  const invalidSymmetric: Jwk = { kty: "oct", k: "!!" };
  assertJwkError(() => canonicalJwkJson(invalidSymmetric), "invalidBase64");
});

test("RFC 9964 の AKP JWK を往復し、サムプリントが kid と一致する", async () => {
  for (const vector of RFC9964_JOSE_VECTORS) {
    const publicKey = decodeHex(vector.publicKeyHex);
    const publicJwk: Jwk = {
      kty: "AKP",
      alg: algorithmJoseName(vector.algorithm),
      pub: encodeBase64Url(publicKey),
      priv: undefined,
    };

    // 公開鍵の JWK はデコードとエンコードを往復する
    assert.deepEqual(decodeJwk(encodeJwk(publicJwk)), publicJwk, `${vector.id} の JWK 往復`);
    // 必須メンバーは RFC 9964 Section 6 の alg / kty / pub を辞書順に並べる
    assert.equal(
      canonicalJwkJson(publicJwk),
      `{"alg":"${publicJwk.alg}","kty":"AKP","pub":"${publicJwk.pub}"}`,
      `${vector.id} の正規化 JSON`,
    );
    // サムプリントは付録 A.1 の JWK の kid と一致する
    assert.equal(
      encodeBase64Url(await jwkThumbprintSha256(cryptoImpl, publicJwk)),
      vector.jwkThumbprint,
      `${vector.id} の JWK サムプリント`,
    );
    // CoseKey へは AKP の鍵として変換され、公開鍵は付録 A.1 の raw_public_key と一致する
    assert.deepEqual(jwkToCoseKey(publicJwk), mlDsaKey(vector.algorithm, publicKey));

    // 秘密鍵は RFC 9964 Section 4 の 32 バイトの seed (付録 A.1 は全ゼロ)
    const privateJwk: Jwk = {
      ...publicJwk,
      priv: encodeBase64Url(new Uint8Array(32)),
    };
    assert.deepEqual(
      jwkToCoseKey(privateJwk),
      mlDsaKeyWithPrivateKey(vector.algorithm, publicKey, new Uint8Array(32)),
      `${vector.id} の秘密鍵付き AKP 変換`,
    );
    assert.deepEqual(coseKeyToJwk(jwkToCoseKey(privateJwk)), privateJwk);
    // サムプリントは秘密鍵のメンバーの有無に依存しない
    assert.equal(canonicalJwkJson(privateJwk), canonicalJwkJson(publicJwk));
  }
});

test("AKP の未知のアルゴリズムと欠けたメンバーを拒否する", () => {
  // RFC 9964 以外の AKP の alg は CoseKey に表現できない
  assertJwkError(
    () => jwkToCoseKey(decodeJwk('{"kty":"AKP","alg":"ML-DSA-99","pub":"AA"}')),
    "unsupportedAlgorithm",
  );
  // alg / pub は必須である
  assertJwkError(() => decodeJwk('{"kty":"AKP","pub":"AA"}'), "unexpectedType");
  assertJwkError(() => decodeJwk('{"kty":"AKP","alg":"ML-DSA-65"}'), "unexpectedType");
  // base64url として復号できない pub を拒否する
  assertJwkError(
    () => jwkToCoseKey(decodeJwk('{"kty":"AKP","alg":"ML-DSA-65","pub":"***"}')),
    "invalidBase64",
  );
});
