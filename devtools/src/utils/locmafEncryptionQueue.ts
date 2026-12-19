/**
 * LOCMAF のサンプル暗号化と送信を直列化するキュー
 *
 * WebCodecs の出力順を保つため、暗号化は sample ごとに非同期的に完了するが、送信は
 * 到着順で 1 件ずつ行う必要がある。暗号化の待機中に停止・再配信された場合は、古い
 * 処理の結果を送らず、古い失敗で新しい配信の状態を上書きしない。
 */

/**
 * 1 件の暗号化と送信の処理
 */
export interface LocmafEncryptionTask<T> {
  /** 処理を実行してよい現在の配信か判定する */
  readonly isCurrent: () => boolean;
  /** 暗号化などの非同期処理を行う */
  readonly encrypt: () => Promise<T>;
  /** 現在の配信であることを確認したうえで、暗号化結果を送る */
  readonly send: (value: T) => void;
  /** 現在の配信の失敗として報告する */
  readonly onError: (error: unknown) => void;
}

/**
 * 暗号化の非同期処理を FIFO で直列化する
 *
 * `reset()` は世代を進め、再配信後に古いキューへ積まれた処理を実行しない。実行中の
 * 処理は `isCurrent` の判定で送信・エラー報告を抑止する。
 */
export class LocmafEncryptionQueue {
  private tail: Promise<void> = Promise.resolve();
  private generation = 0;

  /**
   * 1 件の処理を末尾へ積む
   *
   * キューの処理が失敗しても、次の処理は実行する。暗号化・送信の失敗は `onError` で
   * 受け止め、呼び出し側の未処理 rejection にしない。
   */
  enqueue<T>(task: LocmafEncryptionTask<T>): void {
    const generation = this.generation;
    this.tail = this.tail
      .then(async () => {
        if (generation !== this.generation) {
          return;
        }
        await this.run(task, () => generation === this.generation);
      })
      .catch(() => {
        // run は失敗を onError へ渡す契約であり、ここへ来るのは想定外の例外だけである。
        // キューの連鎖を止めず、次の sample の処理を続ける。
      });
  }

  /**
   * 積まれている処理を破棄し、世代を進める
   *
   * 実行中の処理は完了しても送信しない。新しい配信の処理は新しい世代で実行する。
   */
  reset(): void {
    this.generation++;
    this.tail = Promise.resolve();
  }

  private async run<T>(
    task: LocmafEncryptionTask<T>,
    isGenerationCurrent: () => boolean,
  ): Promise<void> {
    const isCurrent = (): boolean => isGenerationCurrent() && task.isCurrent();
    if (!isCurrent()) {
      return;
    }
    try {
      const value = await task.encrypt();
      // 暗号化を待つ間にも停止・再配信が起こり得るため、送信の直前に確認する
      if (!isCurrent()) {
        return;
      }
      task.send(value);
    } catch (error) {
      // 古い配信の失敗で、新しい配信の状態を上書きしない
      if (isCurrent()) {
        task.onError(error);
      }
    }
  }
}
