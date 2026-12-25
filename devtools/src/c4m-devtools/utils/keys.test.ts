/**
 * C4M DevTools の鍵生成と鍵入力の解釈のテスト
 */

import { test, assert } from "vite-plus/test";
import { C4M } from "moqt-js";
import {
  bytesToHex,
  describeJwk,
  generateKey,
  hasPrivateKey,
  inspectKeyInput,
  parseJwkInput,
  parseSecretInput,
  publicJwkOf,
} from "./keys";

const cryptoImpl = new C4M.WebCrypto();
const TEXT_ENCODER = new TextEncoder();
/** テストで明示する claim label 設定 (C4M 02 付録 A の検証用 preset) */
const CLAIM_LABELS = C4M.C4M_DRAFT_02_EXAMPLE_CLAIM_LABELS;

/** ML-DSA のアルゴリズムと JOSE のアルゴリズム名 (RFC 9964 Section 5) */
const ML_DSA_ALGORITHMS = [
  { algorithm: "MlDsa44", joseName: "ML-DSA-44" },
  { algorithm: "MlDsa65", joseName: "ML-DSA-65" },
  { algorithm: "MlDsa87", joseName: "ML-DSA-87" },
] as const;

/**
 * この実行環境の Web Crypto API が ML-DSA の署名 / 検証に対応しているかを返す
 *
 * ML-DSA の Web Crypto 実装は Chrome / Edge 155+ と Node 24.7 以降で動作し、Node 22
 * などでは generateKey が失敗する。単体テストは CI の複数の Node.js で実行される
 * ため、対応環境では鍵生成と署名 / 検証を、非対応環境ではエラーになることを確かめる。
 *
 * TypeScript 7.0 の lib.dom は Web Crypto の Modern Algorithms と
 * `SubtleCrypto.supports` を型として持たないため、実行時に存在を確かめてから呼ぶ。
 */
function mlDsaSupported(): boolean {
  const subtleCryptoConstructor: unknown = globalThis.SubtleCrypto;
  if (typeof subtleCryptoConstructor !== "function") {
    return false;
  }
  const subtleCryptoWithSupports = subtleCryptoConstructor as {
    supports?: (operation: string, algorithm: string) => boolean;
  };
  if (typeof subtleCryptoWithSupports.supports !== "function") {
    return false;
  }
  return subtleCryptoWithSupports.supports("sign", "ML-DSA-65");
}

test("ES256 の鍵ペアを生成してトークンを発行 / 検証できる", async () => {
  const generated = await generateKey("Es256");
  assert.equal(generated.kind, "asymmetric");
  if (generated.kind !== "asymmetric") {
    return;
  }
  assert.equal(generated.algorithm, "Es256");
  // 秘密鍵の JWK にだけ d があり、公開鍵の JWK には無い
  assert.equal(generated.publicJwk.kty, "EC");
  assert.equal(generated.privateJwk.kty, "EC");
  if (generated.publicJwk.kty === "EC" && generated.privateJwk.kty === "EC") {
    assert.equal(generated.publicJwk.d, undefined);
    assert.notEqual(generated.privateJwk.d, undefined);
  }

  const claims = C4M.createCatClaims();
  claims.issuer = "https://auth.example.com";
  const tokenBytes = await new C4M.CatTokenBuilder({
    claims,
    claimLabels: CLAIM_LABELS,
  }).buildCose(cryptoImpl, generated.privateCoseKey);
  const token = C4M.CatToken.decode(tokenBytes, CLAIM_LABELS);
  await token.verify(cryptoImpl, generated.publicCoseKey);
  assert.equal(token.header().algorithm, "Es256");
});

test("EdDSA の鍵ペアを生成してトークンを発行 / 検証できる", async () => {
  const generated = await generateKey("EdDsa");
  assert.equal(generated.kind, "asymmetric");
  if (generated.kind !== "asymmetric") {
    return;
  }
  const claims = C4M.createCatClaims();
  claims.issuer = "https://auth.example.com";
  const tokenBytes = await new C4M.CatTokenBuilder({ claims, claimLabels: CLAIM_LABELS }).buildCose(
    cryptoImpl,
    generated.privateCoseKey,
  );
  const token = C4M.CatToken.decode(tokenBytes, CLAIM_LABELS);
  await token.verify(cryptoImpl, generated.publicCoseKey);
  assert.equal(token.header().algorithm, "EdDsa");
});

test("ML-DSA の鍵ペアを生成してトークンを発行 / 検証できる", async () => {
  const available = mlDsaSupported();
  for (const { algorithm, joseName } of ML_DSA_ALGORITHMS) {
    if (!available) {
      // 非対応環境では generateKey が例外を投げ、画面の keyError に表示できる
      const error = await generateKey(algorithm).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      assert.isTrue(error instanceof Error, `${joseName} の鍵生成が失敗しなかった`);
      if (error instanceof Error) {
        assert.match(error.message, /ML-DSA key generation failed/);
      }
      continue;
    }
    const generated = await generateKey(algorithm);
    assert.equal(generated.kind, "asymmetric");
    if (generated.kind !== "asymmetric") {
      return;
    }
    assert.equal(generated.algorithm, algorithm);
    // 公開鍵と秘密鍵の JWK はどちらも AKP であり、alg は JOSE の名前になる
    assert.equal(generated.publicJwk.kty, "AKP");
    assert.equal(generated.privateJwk.kty, "AKP");
    if (generated.publicJwk.kty !== "AKP" || generated.privateJwk.kty !== "AKP") {
      return;
    }
    assert.equal(generated.publicJwk.alg, joseName);
    assert.equal(generated.privateJwk.alg, joseName);
    // 公開鍵の JWK は秘密鍵のメンバー priv を持たず、秘密鍵の JWK は 32 バイトの
    // seed を priv に持つ
    assert.equal(generated.publicJwk.priv, undefined);
    assert.notEqual(generated.privateJwk.priv, undefined);
    if (generated.privateJwk.priv !== undefined) {
      assert.equal(C4M.decodeBase64Url(generated.privateJwk.priv).length, 32);
    }
    // 公開鍵の長さは RFC 9964 Section 5 Table 1 の値と一致する
    assert.equal(
      C4M.decodeBase64Url(generated.publicJwk.pub).length,
      C4M.mlDsaPublicKeyLength(algorithm),
    );

    const claims = C4M.createCatClaims();
    claims.issuer = "https://auth.example.com";
    const tokenBytes = await new C4M.CatTokenBuilder({
      claims,
      claimLabels: CLAIM_LABELS,
    }).buildCose(cryptoImpl, generated.privateCoseKey);
    const token = C4M.CatToken.decode(tokenBytes, CLAIM_LABELS);
    await token.verify(cryptoImpl, generated.publicCoseKey);
    assert.equal(token.header().algorithm, algorithm);
  }
});

test("HMAC の対称鍵を生成できる", async () => {
  const generated = await generateKey("HmacSha256");
  assert.equal(generated.kind, "symmetric");
  if (generated.kind !== "symmetric") {
    return;
  }
  assert.equal(generated.secret.length, 32);
  assert.notEqual(bytesToHex(generated.secret), bytesToHex(new Uint8Array(32)));
  // 表示用の 16 進文字列は 2 桁ゼロ埋めにする
  assert.equal(bytesToHex(new Uint8Array([0x00, 0xab])), "00ab");
});

test("対称鍵の入力を解釈できる", () => {
  // 16 進 (0x 付きも可)
  assert.deepEqual(parseSecretInput("000102", "detect"), {
    secret: new Uint8Array([0, 1, 2]),
    format: "hex",
  });
  assert.deepEqual(parseSecretInput("0x00ff", "hex"), {
    secret: new Uint8Array([0, 255]),
    format: "hex",
  });
  // base64url
  assert.deepEqual(parseSecretInput("Zm9v", "detect"), {
    secret: TEXT_ENCODER.encode("foo"),
    format: "base64url",
  });
  // テキスト
  assert.deepEqual(parseSecretInput("secret!", "detect"), {
    secret: TEXT_ENCODER.encode("secret!"),
    format: "text",
  });
  // detect は base64url として読める文字列を base64url として扱う
  assert.deepEqual(parseSecretInput("password", "detect"), {
    secret: C4M.tryDecodeBase64OrUrl("password"),
    format: "base64url",
  });
  // 明示した形式の不正はエラー
  assert.throws(() => parseSecretInput("abc", "hex"), /invalid hex secret/);
  assert.throws(() => parseSecretInput("!!!", "base64url"), /invalid base64url secret/);
  // 空は undefined
  assert.equal(parseSecretInput("", "detect"), undefined);
  assert.equal(parseSecretInput("   ", "detect"), undefined);
});

test("JWK の入力を解釈できる", () => {
  const generatedJwk = '{"kty":"oct","k":"AQID"}';
  const parsed = parseJwkInput(generatedJwk);
  assert.equal(parsed.jwk.kty, "oct");
  assert.deepEqual(parsed.coseKey, C4M.symmetricKey(new Uint8Array([1, 2, 3])));
  // 不正な JWK はエラー
  assert.throws(() => parseJwkInput("not json"), /invalid JWK JSON/);
});

test("AKP の JWK を解釈して CoseKey にできる", () => {
  // 公開鍵だけの AKP JWK は priv を持たない CoseKey になる
  const publicJwk = parseJwkInput('{"kty":"AKP","alg":"ML-DSA-44","pub":"AA"}');
  assert.equal(publicJwk.jwk.kty, "AKP");
  assert.deepEqual(publicJwk.coseKey, C4M.mlDsaKey("MlDsa44", new Uint8Array([0])));
  // 秘密鍵の priv は seed として CoseKey の秘密鍵になる
  const privateJwk = parseJwkInput('{"kty":"AKP","alg":"ML-DSA-65","pub":"AA","priv":"AQ"}');
  assert.equal(privateJwk.jwk.kty, "AKP");
  assert.deepEqual(
    privateJwk.coseKey,
    C4M.mlDsaKeyWithPrivateKey("MlDsa65", new Uint8Array([0]), new Uint8Array([1])),
  );
});

test("AKP の JWK は priv の有無で公開鍵 / 秘密鍵を区別する", () => {
  for (const { joseName } of ML_DSA_ALGORITHMS) {
    const publicInspection = inspectKeyInput(
      `{"kty":"AKP","alg":"${joseName}","pub":"AA"}`,
      "detect",
    );
    assert.equal(publicInspection.type, "jwk");
    if (publicInspection.type === "jwk") {
      assert.equal(publicInspection.hasPrivateKey, false);
      assert.equal(describeJwk(publicInspection.jwk), `AKP ${joseName} (public key)`);
    }
    const privateInspection = inspectKeyInput(
      `{"kty":"AKP","alg":"${joseName}","pub":"AA","priv":"AQ"}`,
      "detect",
    );
    assert.equal(privateInspection.type, "jwk");
    if (privateInspection.type === "jwk") {
      assert.equal(privateInspection.hasPrivateKey, true);
      assert.equal(describeJwk(privateInspection.jwk), `AKP ${joseName} (private key)`);
    }
  }
});

test("公開鍵の JWK から秘密鍵のメンバーを除ける", () => {
  const privateJwk = C4M.decodeJwk('{"kty":"EC","crv":"P-256","x":"AA","y":"AA","d":"AA"}');
  assert.deepEqual(publicJwkOf(privateJwk), {
    kty: "EC",
    crv: "P-256",
    x: "AA",
    y: "AA",
    d: undefined,
  });
});

test("AKP の JWK から秘密鍵のメンバー priv を除ける", () => {
  const privateJwk = C4M.decodeJwk('{"kty":"AKP","alg":"ML-DSA-87","pub":"AA","priv":"AQ"}');
  assert.deepEqual(publicJwkOf(privateJwk), {
    kty: "AKP",
    alg: "ML-DSA-87",
    pub: "AA",
    priv: undefined,
  });
  // 公開鍵だけの JWK は変えない
  const publicJwk = C4M.decodeJwk('{"kty":"AKP","alg":"ML-DSA-87","pub":"AA"}');
  assert.deepEqual(publicJwkOf(publicJwk), publicJwk);
});

test("鍵入力の解釈結果を返す", () => {
  // 空
  assert.deepEqual(inspectKeyInput("", "detect"), { type: "empty" });
  // secret は形式とバイト数を返す
  assert.deepEqual(inspectKeyInput("000102", "detect"), {
    type: "secret",
    secret: new Uint8Array([0, 1, 2]),
    format: "hex",
  });
  assert.deepEqual(inspectKeyInput("secret!", "detect"), {
    type: "secret",
    secret: TEXT_ENCODER.encode("secret!"),
    format: "text",
  });
  // 形式を明示した不正はエラーとして返す
  const error = inspectKeyInput("abc", "hex");
  assert.equal(error.type, "error");
  if (error.type === "error") {
    assert.match(error.message, /invalid hex secret/);
  }
  // 不正な JWK もエラーとして返す
  assert.equal(inspectKeyInput("{not json}", "detect").type, "error");
});

test("JWK の解釈結果は公開鍵 / 秘密鍵を区別する", () => {
  const publicInspection = inspectKeyInput(
    '{"kty":"EC","crv":"P-256","x":"AA","y":"AA"}',
    "detect",
  );
  assert.equal(publicInspection.type, "jwk");
  if (publicInspection.type === "jwk") {
    assert.equal(publicInspection.hasPrivateKey, false);
    assert.equal(describeJwk(publicInspection.jwk), "EC P-256 (public key)");
  }
  const privateInspection = inspectKeyInput(
    '{"kty":"EC","crv":"P-256","x":"AA","y":"AA","d":"AA"}',
    "detect",
  );
  assert.equal(privateInspection.type, "jwk");
  if (privateInspection.type === "jwk") {
    assert.equal(privateInspection.hasPrivateKey, true);
    assert.equal(describeJwk(privateInspection.jwk), "EC P-256 (private key)");
  }
  // oct は常に署名に使える
  assert.equal(hasPrivateKey(C4M.decodeJwk('{"kty":"oct","k":"AQID"}')), true);
  assert.equal(describeJwk(C4M.decodeJwk('{"kty":"oct","k":"AQID"}')), "oct (symmetric secret)");
  assert.equal(
    describeJwk(C4M.decodeJwk('{"kty":"OKP","crv":"Ed25519","x":"AA"}')),
    "OKP Ed25519 (public key)",
  );
});
