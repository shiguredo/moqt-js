import type { ReadonlySignal } from "@preact/signals";

/**
 * signal を読み取り、呼び出し元の購読に依存として登録する
 *
 * signal の値そのものを使わない場所でも、値を読むと Preact signals の購読
 * (computed / effect / コンポーネントの描画) に関係が登録される。読み取りを
 * 式文にすると `no-unused-expressions` に、`void` を付けると
 * `no-meaningless-void-operator` に抵触するため、この helper で読み取りを担う。
 *
 * @param trackedSignal - 依存として登録する signal
 * @returns signal の現在の値 (呼び出し側で使わなくてもよい)
 */
export function trackSignal<T>(trackedSignal: ReadonlySignal<T>): T {
  return trackedSignal.value;
}
