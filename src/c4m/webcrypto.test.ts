/**
 * Web Crypto API を使う署名 / 検証実装のテスト
 *
 * 成功系の大半は cat.test.ts のベクタ検証で覆う。ここでは仕様の既知ベクタ
 * (FIPS 180-4 のダイジェスト、RFC 8032 Section 7.1 の Ed25519) と、
 * 鍵の種別・長さのエラーパスを固定する。
 * 対応する全アルゴリズムの round-trip・改ざんの拒否・署名長の検査は
 * webcrypto.prop.ts の PBT が任意入力で検証する。
 */

import { test, assert } from "vite-plus/test";
import {
  CryptoError,
  ec2Key,
  ec2KeyWithPrivateKey,
  ed25519Key,
  ed25519KeyWithPrivateKey,
  mlDsaKey,
  mlDsaKeyWithPrivateKey,
  mlDsaSignatureLength,
  symmetricKey,
} from "./crypto";
import { coseMessageSignature, coseMessageSigningInput, decodeCoseMessage } from "./cose";
import { WebCrypto } from "./webcrypto";
import { captureRejectedError, decodeHex, encodeHex, mlDsaSupported } from "./testSupport";
import { RFC9964_COSE_VECTORS, RFC9964_JOSE_VECTORS } from "./rfc9964TestVectors";

const cryptoImpl = new WebCrypto();

/** 非同期処理の CryptoError を捕捉する */
async function captureCryptoError(run: () => Promise<unknown>): Promise<CryptoError> {
  const error = await captureRejectedError(run);
  assert.ok(error instanceof CryptoError, `CryptoError を期待したが ${String(error)} が送出された`);
  return error;
}

test("SHA-256 / SHA-384 / SHA-512 のダイジェストを計算できる", async () => {
  const message = new TextEncoder().encode("abc");
  assert.equal(
    encodeHex(await cryptoImpl.digest("Sha256", message)),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  assert.equal(
    encodeHex(await cryptoImpl.digest("Sha384", message)),
    "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7",
  );
  assert.equal(
    encodeHex(await cryptoImpl.digest("Sha512", message)),
    "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
  );
});

test("Ed25519 は RFC 8032 Section 7.1 のテストベクタ 1 と一致する署名を生成する", async () => {
  const publicKeyBytes = decodeHex(
    "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
  );
  const privateKeyBytes = decodeHex(
    "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
  );
  // メッセージが空のときの署名 (RFC 8032 Section 7.1)
  const expectedSignature = decodeHex(
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
  );
  const privateKey = ed25519KeyWithPrivateKey(publicKeyBytes, privateKeyBytes);
  const signature = await cryptoImpl.sign("EdDsa", privateKey, new Uint8Array(0));
  assert.deepEqual(signature, expectedSignature);
  await cryptoImpl.verify("EdDsa", ed25519Key(publicKeyBytes), new Uint8Array(0), signature);
});

test("鍵の種別とアルゴリズムの不一致を拒否する", async () => {
  const message = new TextEncoder().encode("message");
  const symmetric = symmetricKey(new Uint8Array(32).fill(0x01));
  const ecPublic = ec2Key("P256", new Uint8Array(32), new Uint8Array(32));
  // 対称鍵で ECDSA は署名できない
  const symmetricWithEcdsa = await captureCryptoError(() =>
    cryptoImpl.sign("Es256", symmetric, message),
  );
  assert.equal(symmetricWithEcdsa.code, "unsupportedKey");
  // EC2 鍵で HMAC は署名できない
  const ecWithHmac = await captureCryptoError(() =>
    cryptoImpl.sign("HmacSha256", ecPublic, message),
  );
  assert.equal(ecWithHmac.code, "unsupportedKey");
  // 曲線の不一致
  const p256Private = ec2KeyWithPrivateKey(
    "P256",
    new Uint8Array(32).fill(0x01),
    new Uint8Array(32).fill(0x02),
    new Uint8Array(32).fill(0x03),
  );
  const curveMismatch = await captureCryptoError(() =>
    cryptoImpl.sign("Es384", p256Private, message),
  );
  assert.equal(curveMismatch.code, "unsupportedKey");
});

test("秘密鍵の無い署名を拒否する", async () => {
  const message = new TextEncoder().encode("message");
  const ecPublic = ec2Key("P256", new Uint8Array(32), new Uint8Array(32));
  const missingEcPrivateKey = await captureCryptoError(() =>
    cryptoImpl.sign("Es256", ecPublic, message),
  );
  assert.equal(missingEcPrivateKey.code, "missingPrivateKey");
  const ed25519Public = ed25519Key(new Uint8Array(32));
  const missingEd25519PrivateKey = await captureCryptoError(() =>
    cryptoImpl.sign("EdDsa", ed25519Public, message),
  );
  assert.equal(missingEd25519PrivateKey.code, "missingPrivateKey");
  const mlDsaPublic = mlDsaKey("MlDsa65", new Uint8Array(1952));
  const missingMlDsaPrivateKey = await captureCryptoError(() =>
    cryptoImpl.sign("MlDsa65", mlDsaPublic, message),
  );
  assert.equal(missingMlDsaPrivateKey.code, "missingPrivateKey");
});

test("不正な鍵の長さを拒否する", async () => {
  const message = new TextEncoder().encode("message");
  // 空の対称鍵
  const emptySymmetricKey = await captureCryptoError(() =>
    cryptoImpl.sign("HmacSha256", symmetricKey(new Uint8Array(0)), message),
  );
  assert.equal(emptySymmetricKey.code, "invalidKey");
  // 座標長が足りない EC2 鍵
  const shortEcKey = await captureCryptoError(() =>
    cryptoImpl.sign("Es256", ec2Key("P256", new Uint8Array(31), new Uint8Array(32)), message),
  );
  assert.equal(shortEcKey.code, "invalidKey");
  // 公開鍵が 32 バイトでない Ed25519 鍵
  const shortEd25519Key = await captureCryptoError(() =>
    cryptoImpl.sign(
      "EdDsa",
      ed25519KeyWithPrivateKey(new Uint8Array(31), new Uint8Array(32)),
      message,
    ),
  );
  assert.equal(shortEd25519Key.code, "invalidKey");
  // 公開鍵が 1952 バイトでない ML-DSA-65 の AKP 鍵
  const shortMlDsaKey = await captureCryptoError(() =>
    cryptoImpl.sign(
      "MlDsa65",
      mlDsaKeyWithPrivateKey("MlDsa65", new Uint8Array(1951), new Uint8Array(32)),
      message,
    ),
  );
  assert.equal(shortMlDsaKey.code, "invalidKey");
  // seed が 32 バイトでない ML-DSA-65 の AKP 鍵
  const expandedMlDsaKey = await captureCryptoError(() =>
    cryptoImpl.sign(
      "MlDsa65",
      mlDsaKeyWithPrivateKey("MlDsa65", new Uint8Array(1952), new Uint8Array(4032)),
      message,
    ),
  );
  assert.equal(expandedMlDsaKey.code, "invalidKey");
  // 鍵の alg と署名アルゴリズムの不一致
  const mlDsaAlgorithmMismatch = await captureCryptoError(() =>
    cryptoImpl.sign(
      "MlDsa44",
      mlDsaKeyWithPrivateKey("MlDsa65", new Uint8Array(1952), new Uint8Array(32)),
      message,
    ),
  );
  assert.equal(mlDsaAlgorithmMismatch.code, "unsupportedKey");
});

test("ML-DSA は Web Crypto API が対応する環境では RFC 9964 の署名ベクタを検証し、鍵で往復できる", async () => {
  const seed = new Uint8Array(32);
  if (!mlDsaSupported()) {
    // Node 22 の Web Crypto API は ML-DSA を実装していない。鍵の形が正しくても
    // 署名 / 検証は unsupportedAlgorithm で失敗することを確認する
    const vector = RFC9964_JOSE_VECTORS[0];
    assert.ok(vector !== undefined);
    const publicKey = decodeHex(vector.publicKeyHex);
    const message = decodeHex(vector.rawToBeSignedHex);
    const signError = await captureCryptoError(() =>
      cryptoImpl.sign(
        vector.algorithm,
        mlDsaKeyWithPrivateKey(vector.algorithm, publicKey, seed),
        message,
      ),
    );
    assert.equal(signError.code, "unsupportedAlgorithm");
    const verifyError = await captureCryptoError(() =>
      cryptoImpl.verify(
        vector.algorithm,
        mlDsaKey(vector.algorithm, publicKey),
        message,
        decodeHex(vector.rawSignatureHex),
      ),
    );
    assert.equal(verifyError.code, "unsupportedAlgorithm");
    return;
  }

  // 付録 A.1 の署名対象バイト列と署名を、付録 A.1 の公開鍵で検証する
  for (const vector of RFC9964_JOSE_VECTORS) {
    const key = mlDsaKey(vector.algorithm, decodeHex(vector.publicKeyHex));
    await cryptoImpl.verify(
      vector.algorithm,
      key,
      decodeHex(vector.rawToBeSignedHex),
      decodeHex(vector.rawSignatureHex),
    );
  }
  // 付録 A.2 の COSE_Sign1 をデコードし、Sig_structure を組み立てて検証する
  for (const vector of RFC9964_COSE_VECTORS) {
    const message = decodeCoseMessage(decodeHex(vector.sign1Hex));
    const key = mlDsaKey(vector.algorithm, decodeHex(vector.publicKeyHex));
    await cryptoImpl.verify(
      vector.algorithm,
      key,
      coseMessageSigningInput(message),
      coseMessageSignature(message),
    );
  }
  // RFC 9964 の付録 A は全ゼロの seed から作った鍵で署名している。Web Crypto API は
  // 乱数を使う署名 (hedged) を返す実装があるため署名バイト列はベクタと比較せず、
  // 検証できることと署名長だけを確認する
  const message = new TextEncoder().encode("ML-DSA round trip");
  for (const vector of RFC9964_JOSE_VECTORS) {
    const publicKey = decodeHex(vector.publicKeyHex);
    const privateKey = mlDsaKeyWithPrivateKey(vector.algorithm, publicKey, seed);
    const publicCoseKey = mlDsaKey(vector.algorithm, publicKey);
    const signature = await cryptoImpl.sign(vector.algorithm, privateKey, message);
    assert.equal(signature.length, mlDsaSignatureLength(vector.algorithm));
    await cryptoImpl.verify(vector.algorithm, publicCoseKey, message, signature);
  }
});

test("ML-DSA の署名長が一致しない署名を拒否する", async () => {
  const vector = RFC9964_JOSE_VECTORS[0];
  assert.ok(vector !== undefined);
  const key = mlDsaKey(vector.algorithm, decodeHex(vector.publicKeyHex));
  const message = decodeHex(vector.rawToBeSignedHex);
  const signature = decodeHex(vector.rawSignatureHex);
  // 長さが 1 バイト短い署名
  const shortSignature = await captureCryptoError(() =>
    cryptoImpl.verify(vector.algorithm, key, message, signature.slice(1)),
  );
  assert.equal(shortSignature.code, "invalidSignatureLength");
  // 長さが 1 バイト長い署名
  const longSignature = new Uint8Array(signature.length + 1);
  longSignature.set(signature);
  const longSignatureError = await captureCryptoError(() =>
    cryptoImpl.verify(vector.algorithm, key, message, longSignature),
  );
  assert.equal(longSignatureError.code, "invalidSignatureLength");
});
