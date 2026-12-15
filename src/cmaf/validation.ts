/**
 * CMAF Header 生成で使う入力値の検証
 */

import { CmafError } from "./errors";

/**
 * 整数が minimum〜maximum に収まっていることを確認する
 *
 * 型で表現されていても実行時に不正な値が渡される可能性があるため、引数は
 * unknown で受け取って型と範囲の両方を確認する。メッセージには期待する範囲と
 * 実際の値を含める。
 */
export function assertIntegerInRange(
  value: unknown,
  minimum: number,
  maximum: number,
  field: string,
): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new CmafError(
      `invalid ${field}: expected an integer in ${minimum}-${maximum}, got ${String(value)}`,
    );
  }
}

/**
 * 値が boolean であることを確認する
 */
export function assertBoolean(value: unknown, field: string): asserts value is boolean {
  if (typeof value !== "boolean") {
    throw new CmafError(`invalid ${field}: expected a boolean, got ${String(value)}`);
  }
}

/**
 * 値が string であることを確認する
 */
export function assertString(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string") {
    throw new CmafError(`invalid ${field}: expected a string, got ${String(value)}`);
  }
}
