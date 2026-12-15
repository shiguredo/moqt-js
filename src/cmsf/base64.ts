/**
 * CMSF catalog の inline 初期化データ用 Base64
 *
 * draft-ietf-moq-msf-02 §5.1.7 の initDataList で `type: "inline"` の data は
 * Base64 でエンコードした初期化データである。ブラウザ・Node.js のどちらの環境でも
 * 同じ結果になるよう、ここで標準 Base64 (RFC 4648 Section 4) を自前で実装する。
 */

/** 標準 Base64 のアルファベット */
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * バイト列をパディング付きの標準 Base64 にする
 *
 * @param bytes - エンコードするバイト列
 * @returns RFC 4648 Section 4 の標準 Base64 文字列
 */
export function encodeInlineInitData(bytes: Uint8Array): string {
  let result = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1] ?? 0;
    const third = bytes[index + 2] ?? 0;
    const remaining = bytes.length - index;
    const chunk = (first << 16) | (second << 8) | third;
    result += BASE64_ALPHABET[(chunk >> 18) & 0x3f] ?? "";
    result += BASE64_ALPHABET[(chunk >> 12) & 0x3f] ?? "";
    if (remaining > 1) {
      result += BASE64_ALPHABET[(chunk >> 6) & 0x3f] ?? "";
    } else {
      result += "=";
    }
    if (remaining > 2) {
      result += BASE64_ALPHABET[chunk & 0x3f] ?? "";
    } else {
      result += "=";
    }
  }
  return result;
}

/**
 * Base64 の 1 文字を 6 ビット値にする
 */
function base64Value(character: string): number {
  const value = BASE64_ALPHABET.indexOf(character);
  if (value === -1) {
    throw new Error(`invalid inline init data: invalid Base64 character '${character}'`);
  }
  return value;
}

/**
 * パディング付き・パディング無しの標準 Base64 をバイト列にする
 *
 * draft-ietf-moq-msf-02 §5.1.7 の initDataList inline data は Base64 である。
 * 標準の Base64 (RFC 4648 Section 4) を受理し、パディングは省略してもよい。
 * base64url のアルファベット (`-` / `_`) は受理しない。
 *
 * @param text - デコードする標準 Base64 文字列
 * @returns デコードしたバイト列
 * @throws Error 文字種、長さ、パディングが不正な場合
 */
export function decodeInlineInitData(text: string): Uint8Array {
  let padding = 0;
  while (text.endsWith("=")) {
    text = text.slice(0, -1);
    padding++;
    if (padding > 2) {
      throw new Error("invalid inline init data: Base64 padding must be at most two characters");
    }
  }
  if (text.includes("=")) {
    throw new Error("invalid inline init data: Base64 padding must be at the end");
  }
  if (padding > 0 && (text.length + padding) % 4 !== 0) {
    throw new Error(
      `invalid inline init data: Base64 with padding must have a length divisible by 4, got ${text.length + padding}`,
    );
  }
  if (text.length % 4 === 1) {
    throw new Error(
      `invalid inline init data: Base64 must not leave a 6-bit remainder, got length ${text.length}`,
    );
  }

  const output = new Uint8Array(Math.floor((text.length * 3) / 4));
  let inputIndex = 0;
  let outputIndex = 0;
  while (inputIndex < text.length) {
    const first = base64Value(text.charAt(inputIndex));
    const second = base64Value(text.charAt(inputIndex + 1));
    const third = inputIndex + 2 < text.length ? base64Value(text.charAt(inputIndex + 2)) : 0;
    const fourth = inputIndex + 3 < text.length ? base64Value(text.charAt(inputIndex + 3)) : 0;
    const remaining = text.length - inputIndex;
    output[outputIndex] = (first << 2) | (second >> 4);
    outputIndex++;
    if (remaining > 2) {
      output[outputIndex] = ((second & 0x0f) << 4) | (third >> 2);
      outputIndex++;
    }
    if (remaining > 3) {
      output[outputIndex] = ((third & 0x03) << 6) | fourth;
      outputIndex++;
    }
    inputIndex += 4;
  }
  return output;
}
