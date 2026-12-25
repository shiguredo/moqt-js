/**
 * 例外から表示用のメッセージを取り出す
 *
 * DOMException には message が空のものがあるため、その場合は name へ落として
 * 理由が空にならないようにする。画面のエラー表示と Ake の保存状態で同じ文言を使う。
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  return error.message === "" ? error.name : error.message;
}
