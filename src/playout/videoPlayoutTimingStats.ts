/**
 * 高レベル購読が持つ映像の再生の計器
 *
 * 低レベルの再生の入口 (`createMediaPlayout`) は映像の計器を持たず、捨てたフレームの
 * 記録先 (`VideoPlayoutTiming`) を注入する。高レベル購読 (`createMediaSubscriber`) は
 * 表示待ちのあふれと提示しなかったフレームを数え、表示を出し先へ渡した枚数と合わせて
 * `VideoReceiverStats.playoutTiming` で公開する。出し先が表示できなかったフレームも
 * 別に数え、presented / lateDropped / queueDropped のどれにも入らない分を区別できるようにする。
 *
 * 数は購読の開始や停止で消えない累積である (`VideoReceiverStats` の他の値と同じ)。
 * 時刻は記録しない。`VideoSubscribeOptions.timing` に独自の記録先を注入すると、捨てた
 * フレームの `VideoFrame.timestamp` を受け取れ、提示しなかったフレームでは表示予定時刻も
 * 受け取れる。
 *
 * 再生の入口が `present` も計器も通さずに閉じたフレーム (復号後の選別で表示しない、出し先が
 * 無い、停止後に復号出力が届いた、合成 timestamp の再生成に失敗した等) と、購読の停止・
 * track の切替・出し先が使えなくなったときに表示待ちを捨てたフレームは、いずれの値にも
 * 含まない。
 */

import type { VideoPlayoutTiming } from "./videoPlayoutSession";

/** 高レベル購読の映像の再生の累積値 */
export interface VideoPlayoutTimingSnapshot {
  /**
   * 表示を出し先へ渡したフレーム数 (累積)
   *
   * `VideoPlayoutOutput.present` が true を返した数である。`MediaStreamTrackGenerator` や
   * canvas へ渡した時点を数え、画面に実際に描画されたことや、その時刻を保証しない。
   * 既定の MediaStream 出力では書き込みの失敗を非同期で受け取るため、失敗したフレームも
   * `presented` に含み得る。
   */
  readonly presented: number;
  /**
   * 出し先が表示できなかったフレーム数 (累積)
   *
   * `VideoPlayoutOutput.present` が false を返したフレームと、throw したフレームを含む
   * (throw してもフレームは閉じ、表示は続く)。`presented` には含めない。
   */
  readonly presentFailed: number;
  /**
   * 提示しなかったフレーム数 (累積)
   *
   * 履歴の復号中に古くなったライブ映像、表示時刻を過ぎたフレーム、同じ表示周期に
   * 重なって提示できなかったフレームを含む
   * (`VideoPlayoutTiming.recordLateDrop` が呼ばれた数)。
   */
  readonly lateDropped: number;
  /**
   * 表示待ちの上限を超えて捨てたフレーム数 (累積)
   *
   * `VideoPlayoutTiming.recordQueueDrop` が呼ばれた数である。上限は
   * `JITTER_BUFFER_MAX_QUEUED_FRAMES` (24 枚) である。購読の停止、track の切替、
   * 出し先が使えなくなったときに表示待ちを捨てた分は含まない。
   */
  readonly queueDropped: number;
}

/**
 * 映像の再生の累積値を数える計器
 *
 * 高レベル購読が 1 つ持ち、購読を作り直しても使い続ける。`VideoPlayoutTiming` として
 * 再生の入口へ渡し、あふれと提示しなかったフレームを数える。表示を出し先へ渡した数は、
 * 高レベル購読が出し先の `present` の結果から記録する。
 */
export class VideoPlayoutTimingStats implements VideoPlayoutTiming {
  private presentedCount = 0;
  private presentFailedCount = 0;
  private lateDroppedCount = 0;
  private queueDroppedCount = 0;

  /** 表示を出し先へ渡したフレームを 1 枚数える */
  recordPresented(): void {
    this.presentedCount++;
  }

  /** 出し先が表示できなかったフレームを 1 枚数える */
  recordPresentFailed(): void {
    this.presentFailedCount++;
  }

  /** 表示待ちの上限を超えて捨てたフレームを 1 枚数える */
  recordQueueDrop(_timestamp: number): void {
    this.queueDroppedCount++;
  }

  /** 提示しなかったフレームを 1 枚数える */
  recordLateDrop(_timestamp: number, _presentationMs: number): void {
    this.lateDroppedCount++;
  }

  /** いまの累積値を返す */
  snapshot(): VideoPlayoutTimingSnapshot {
    return {
      presented: this.presentedCount,
      presentFailed: this.presentFailedCount,
      lateDropped: this.lateDroppedCount,
      queueDropped: this.queueDroppedCount,
    };
  }
}
