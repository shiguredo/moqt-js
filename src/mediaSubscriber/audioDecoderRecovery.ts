/**
 * 音声の復号器がエラーで閉じた後の復帰の状態遷移
 *
 * WebCodecs の `AudioDecoder` が復号エラーで `closed` になると、その後の入力を
 * 復号できない。エラーを受けたら
 * 同じ設定で復号器を作り直さない限り、以後の音は復号されない (Chromium の実測では、
 * 不正な Opus の 1 件のあと、正常な 4 件を渡しても復号出力が 0 件のままだった)。
 *
 * このクラスは、作り直しを始めてよいかの判定と、失敗したときの再試行・打ち切りの
 * 判断だけを持つ。作り直しそのもの (直接復号の `AudioDecoder` の作り直し / Worker の
 * 交換) は呼び出し側 (`createMediaSubscriber`) が行い、結果を `succeeded` / `failed`
 * で返す。状態遷移を純粋にして、時刻を引数で受けることで、実際の復号器が無い環境でも
 * 判断を検証できるようにしている。
 *
 * 非同期の作り直しが重ならないよう、復帰中は新しい復帰を始めない (届いたエラーは
 * 進行中の作り直しに任せる)。失敗したときは間隔を置き、次の音声 Object の到着を
 * 契機に再試行する。同じ失敗を無制限に繰り返さないよう、試行回数には上限を置き、
 * 上限に達したら打ち切る (以後は復帰せず、購読のやり直しでだけ戻る)。
 *
 * 打ち切るのは「復号器の作り直しに失敗した」場合である。復号器がエラーを返すたびに
 * 1 回作り直すのは、壊れた Object を 1 件受け取った場合に必要であり、作り直しが
 * 成功する限り繰り返してよい (次の Object から復号が続く)。
 */

/** 1 回のエラーに対して試す作り直しの回数の上限 */
export const AUDIO_DECODER_RECOVERY_MAX_ATTEMPTS = 3;

/**
 * 作り直しに失敗してから次の試行までの間隔 (ミリ秒)
 *
 * 失敗が続く間に Object の到着ごとに作り直すと、失敗の通知と復号器の生成が
 * 音声の間隔 (20 ms 程度) で繰り返される。復帰できる見込みが薄い失敗を短い間隔で
 * 繰り返さないよう、間隔を空ける。
 */
export const AUDIO_DECODER_RECOVERY_RETRY_DELAY_MS = 500;

/**
 * 復帰の状態
 *
 * - `ready`: 復号器は正常。入力も即時の復帰も通す
 * - `recovering`: 作り直しの進行中。入力を通さず、新しい復帰も始めない
 * - `waiting`: 作り直しに失敗し、次の試行の時刻を待っている。入力を通さない
 * - `exhausted`: 試行の上限に達した。購読のやり直しまで復帰しない
 * - `closed`: 購読が終了した。以後の結果を一切反映しない
 */
export type AudioDecoderRecoveryState = "ready" | "recovering" | "waiting" | "exhausted" | "closed";

/**
 * 作り直しに失敗したときの扱い
 *
 * - `retry`: 間隔を置いて再試行する
 * - `exhausted`: 上限に達したため打ち切る
 * - `stale`: 追い越された世代の結果であるため、何も反映しない
 */
export type AudioDecoderRecoveryFailure = "retry" | "exhausted" | "stale";

/**
 * 音声の復号器のエラー後の復帰を判定する
 *
 * 作り直しの開始ごとに世代番号を進める。作り直しの完了時には、開始時の世代番号を
 * `succeeded` / `failed` へ渡す。その間に購読のやり直しや終了で世代が進んでいれば
 * `stale` となり、古い結果で新しい復号器の状態を上書きしない。
 */
export class AudioDecoderRecovery {
  private phase: AudioDecoderRecoveryState = "ready";
  private generation = 0;
  private attempts = 0;
  private nextAttemptMs = 0;

  /** 現在の状態 */
  get state(): AudioDecoderRecoveryState {
    return this.phase;
  }

  /** 復号へ入力を渡してよいか (正常なときだけ true) */
  get acceptsInput(): boolean {
    return this.phase === "ready";
  }

  /** 今のエラーに対して開始した作り直しの試行回数 */
  get attemptCount(): number {
    return this.attempts;
  }

  /**
   * 復号器のエラーを受けて、作り直しを始めてよいかを判定する
   *
   * 復帰中は新しい作り直しを始めない (非同期の reset を重ねない)。待機中は間隔を
   * 守る。作り直しを始めるときは世代番号を返す。
   *
   * @param nowMs - 現在時刻 (ミリ秒。単調増加する時計)
   * @returns 作り直しの世代番号。始めないときは null
   */
  beginAfterError(nowMs: number): number | null {
    // 待機中に遅れて届いたエラーでも、入力を契機にする場合と同じ間隔と上限を守る
    if (this.phase !== "ready") return this.beginAfterInput(nowMs);
    this.attempts = 1;
    return this.begin();
  }

  /**
   * 音声 Object の到着を受けて、待機中の再試行を始めてよいかを判定する
   *
   * 復帰中・打ち切り・終了のときは始めない。待機中で間隔を過ぎていれば、次の試行を
   * 始める。
   *
   * @param nowMs - 現在時刻 (ミリ秒)
   * @returns 作り直しの世代番号。始めないときは null
   */
  beginAfterInput(nowMs: number): number | null {
    if (this.phase !== "waiting" || nowMs < this.nextAttemptMs) {
      return null;
    }
    this.attempts += 1;
    return this.begin();
  }

  /**
   * 作り直しに成功した
   *
   * @param generation - 作り直しを開始したときの世代番号
   * @returns 反映したときは true。追い越されていれば false
   */
  succeeded(generation: number): boolean {
    if (this.phase !== "recovering" || generation !== this.generation) {
      return false;
    }
    this.phase = "ready";
    this.attempts = 0;
    this.nextAttemptMs = 0;
    return true;
  }

  /**
   * 作り直しに失敗した
   *
   * 上限に達したら `exhausted` にして以後の復帰を止める。それ以外は間隔を置いて
   * `waiting` にする。
   *
   * @param generation - 作り直しを開始したときの世代番号
   * @param nowMs - 現在時刻 (ミリ秒)
   * @returns 再試行するか、打ち切るか、追い越されていたか
   */
  failed(generation: number, nowMs: number): AudioDecoderRecoveryFailure {
    if (this.phase !== "recovering" || generation !== this.generation) {
      return "stale";
    }
    if (this.attempts >= AUDIO_DECODER_RECOVERY_MAX_ATTEMPTS) {
      this.phase = "exhausted";
      return "exhausted";
    }
    this.phase = "waiting";
    this.nextAttemptMs = nowMs + AUDIO_DECODER_RECOVERY_RETRY_DELAY_MS;
    return "retry";
  }

  /** 購読のやり直し。世代を進め、状態と試行回数を初期化する */
  reset(): void {
    this.generation += 1;
    this.phase = "ready";
    this.attempts = 0;
    this.nextAttemptMs = 0;
  }

  /** 購読の終了。進行中の作り直しの結果を反映しないよう世代を進める */
  close(): void {
    this.generation += 1;
    this.phase = "closed";
    this.attempts = 0;
    this.nextAttemptMs = 0;
  }

  /** 作り直しを開始し、世代番号を返す */
  private begin(): number {
    this.generation += 1;
    this.phase = "recovering";
    this.nextAttemptMs = 0;
    return this.generation;
  }
}
