/**
 * 停止時の音声 drain で、flush した Object と復号の出力を対応させる計数
 *
 * 停止の flush は復号前の段に保持していた Object を復号へ流す。復号の出力は投入順に
 * 1 つずつ届くため、復号へ渡す直前に採番した通し番号で対応させ、flush 分の出力が
 * すべて届くまで drain の待ちを続けられるようにする。
 *
 * 待つ範囲は購読の実装で違う。SDK は flush を同期で復号へ渡すため「投入済みの flush 分の
 * 出力」だけを待てば足りる。DevTools は非同期の復号チェーンへ積むため、flush したが
 * まだ復号へ渡っていない分も待たないと、drain が早く終わって末尾を切る。どちらを待つかは
 * 共有の計数ではなく呼び出し側が決める (isFlushSettled と unsubmittedFlushedObjects を
 * 組み合わせる)。
 *
 * 停止の開始時に通し番号の境界を固定し、前の停止の flush 分を今の停止の待ちへ混ぜない。
 * 復号器が未処理の入力を捨てたときは、捨てた分を「復号されなかった flush 分」として残す。
 */
export class AudioDrainFlush {
  /** 復号へ渡した音の通し番号 (復号の出力は投入順に届くため、出力と対応させる) */
  private sequence = 0;
  /** 復号へ渡したが、まだ出力が届いていない音の通し番号 (投入順) */
  private readonly sequences: number[] = [];
  /** 今の停止の flush で復号へ渡した音の通し番号。出力が届くか、捨てるまで残す */
  private readonly flushedSequences = new Set<number>();
  /** 今の停止で待つ flush 分の通し番号の境界 (停止の開始時点の番号。これ以降の分だけ待つ) */
  private boundary = Number.POSITIVE_INFINITY;
  /** 今の停止で flush した件数 (復号へ渡る前の分を含む) */
  private flushedObjects = 0;
  /** 今の停止で復号へ渡した flush 分の件数 */
  private submittedFlushed = 0;
  /** flush したが復号へ渡らなかった件数 (remainingFlushedObjects に含める) */
  private discardedFlushed = 0;

  /**
   * 購読を始めるときに、通し番号と停止ごとの計数を初期化する
   *
   * 停止の開始時には消さない。前の停止の flush 分が出力待ちのまま残っていても、今の停止は
   * 通し番号の境界で区別する。復号器を作り直したときは discardOutputs で外す。
   */
  reset(): void {
    this.sequence = 0;
    this.sequences.length = 0;
    this.flushedSequences.clear();
    this.boundary = Number.POSITIVE_INFINITY;
    this.flushedObjects = 0;
    this.submittedFlushed = 0;
    this.discardedFlushed = 0;
  }

  /**
   * 停止を始めるときに、今の停止で待つ flush 分の境界を固定する
   *
   * これより前の採番 (前の停止の flush 分) と、停止の外の flushed の採番は今の停止に
   * 含めない。前回の停止の未提出・未着・破棄の計数もここで消す。
   */
  beginStop(): void {
    this.boundary = this.sequence;
    this.flushedObjects = 0;
    this.submittedFlushed = 0;
    this.discardedFlushed = 0;
  }

  /**
   * flush した Object の件数を設定する
   *
   * 復号へ渡る前の分も含む。未提出の数は、ここで設定した件数と復号へ渡した件数の差で
   * 求める。
   *
   * @param count - flush した件数
   */
  setFlushedObjects(count: number): void {
    this.flushedObjects = Math.max(0, count);
  }

  /**
   * 復号へ渡す直前に通し番号を採番する
   *
   * 停止の flush で復号へ流した音だけを、今の停止の待ちへ加える。停止の前に投入していた
   * 音の出力が先に届いても、flush 分の待ちは減らさない。
   *
   * @param flushed - 停止の flush で復号へ流した音か
   * @returns 採番した通し番号
   */
  noteSubmit(flushed: boolean): number {
    const sequence = this.sequence;
    this.sequence += 1;
    this.sequences.push(sequence);
    if (flushed && sequence >= this.boundary) {
      this.flushedSequences.add(sequence);
      this.submittedFlushed += 1;
    }
    return sequence;
  }

  /** 復号へ渡したが、出力がまだ届いていない音の件数 (通し番号の対応が残っている数) */
  get pendingOutputs(): number {
    return this.sequences.length;
  }

  /**
   * 復号の出力が 1 つ届いた
   *
   * 復号の出力は投入順に届くため、先頭の通し番号を取り出して flush の待ちから外す。
   */
  noteOutput(): void {
    const sequence = this.sequences.shift();
    if (sequence !== undefined) {
      this.flushedSequences.delete(sequence);
    }
  }

  /**
   * 復号器が未処理の投入と未到着の出力を捨てた
   *
   * flush 分の通し番号が残ったままだと drain が上限まで待ち続け、実際は届かない出力を
   * 「復号されなかった flush 分」として数えられない。捨てた分は remainingFlushedObjects
   * に含めるため、待ちから外しても残りに数える。
   */
  discardOutputs(): void {
    this.sequences.length = 0;
    this.discardedFlushed += this.pendingFlushedObjects;
    this.flushedSequences.clear();
  }

  /** 復号へ渡したが、出力がまだ届いていない flush 分。今の停止の分だけを数える */
  get pendingFlushedObjects(): number {
    let pending = 0;
    for (const sequence of this.flushedSequences) {
      if (sequence >= this.boundary) {
        pending += 1;
      }
    }
    return pending;
  }

  /** flush したが、まだ復号へ渡っていない分 */
  get unsubmittedFlushedObjects(): number {
    return Math.max(0, this.flushedObjects - this.submittedFlushed);
  }

  /**
   * 今の停止で復号されなかった flush 分
   *
   * 復号へ渡る前の分、出力が届いていない分、復号器が捨てた分の合計。drain の結果の
   * `undecodedFlushedObjects` に渡す。
   */
  get remainingFlushedObjects(): number {
    return this.unsubmittedFlushedObjects + this.pendingFlushedObjects + this.discardedFlushed;
  }

  /**
   * 復号へ渡した flush 分の出力がすべて届いたか
   *
   * 復号へ渡る前の flush 分は含めない。DevTools のように未提出の分も待つ呼び出し側は
   * `unsubmittedFlushedObjects === 0` も合わせて判定する。
   */
  get isFlushSettled(): boolean {
    return this.pendingFlushedObjects === 0;
  }
}
