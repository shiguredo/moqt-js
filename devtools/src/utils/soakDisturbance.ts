/**
 * 実リレーの長時間配信テストで、実行環境の乱れと実装の退行を切り分ける純関数
 *
 * 音声の受信の遅れ (`receiveDelayMs`) は、配信側の送信、経路と relay、メインスレッドの
 * 停止、受信側の処理のすべてを含む。受信の遅れが大きいことだけでは、受信側の実装の
 * 退行と実行環境の乱れを区別できない。そのため、受信の遅れとは独立に測った観測から
 * 環境の乱れを判定する。
 *
 * 判定に使う独立した観測は次の 3 つである。
 *
 * - メインスレッドの停止: 受信のコールバックが遅れると受信の遅れが増える。ホストの
 *   停止で説明できる遅れは、実装の退行ではない
 * - 配信側の送信の遅れ: 配信側が送れていない遅れは、受信側の実装の退行ではない
 * - 映像の到着の遅れ: 音声は datagram、映像は stream で届く。別の Track の到着も
 *   同じ回に跳ねていれば、経路と relay の乱れとみなす
 *
 * 音声の受信の遅れそのものは判定に使わない。判定対象と同じ観測で判定すると、実装の
 * 退行を環境の乱れとして扱ってしまうためである。
 *
 * ブラウザ API に依存しない。入力は実リレーの E2E が収集した観測値だけを写したもの。
 */

/** メインスレッドの停止をホストの乱れとみなす長さ (ミリ秒) */
export const SOAK_MAIN_THREAD_STALL_MS = 100;

/** 配信側の送信の遅れの最大を送信側の乱れとみなす長さ (ミリ秒) */
export const SOAK_SEND_LAG_MS = 200;

/**
 * 映像の到着遅れの p95 の最大を経路の乱れとみなす長さ (ミリ秒)
 *
 * 静かな回の実測は最大 234 ms だった。音声は datagram、映像は stream で届くため、
 * 同じ経路の乱れでも観測のタイミングがずれる。そのずれを見込んで、静かな回の実測から
 * 余裕を取った値にする。
 */
export const SOAK_VIDEO_ARRIVAL_MS = 300;

/** 乱れの判定に使う観測値 */
export interface SoakDisturbanceInput {
  /** メインスレッドの停止の最大 (ミリ秒) */
  readonly mainThreadStallMs: number;
  /** 配信側の送信の遅れの最大 (ミリ秒) */
  readonly worstSendLagMs: number;
  /** 映像の到着遅れの p95 の最大 (ミリ秒)。観測できなければ null */
  readonly videoArrivalP95MaxMs: number | null;
}

/** 乱れの判定結果 */
export interface SoakDisturbance {
  /** メインスレッドの停止による乱れ */
  readonly hostDisturbed: boolean;
  /** 配信側の送信の遅れによる乱れ */
  readonly senderDisturbed: boolean;
  /** 経路の乱れ */
  readonly pathDisturbed: boolean;
  /** いずれかの乱れがあったか */
  readonly disturbed: boolean;
}

/**
 * 長時間配信の観測から、実行環境の乱れを判定する
 *
 * 経路の乱れは、音声の受信の遅れとは別の Track (映像) の到着遅れが跳ねたことで示す。
 * 送信側やメインスレッドが乱れている回は、経路ではなく送信側・ホスト側の乱れとして
 * 扱う。音声の受信の遅れそのものは判定に使わない。
 *
 * @param input - 長時間配信の観測値
 */
export function classifySoakDisturbance(input: SoakDisturbanceInput): SoakDisturbance {
  const hostDisturbed = input.mainThreadStallMs >= SOAK_MAIN_THREAD_STALL_MS;
  const senderDisturbed = input.worstSendLagMs >= SOAK_SEND_LAG_MS;
  const pathDisturbed =
    (input.videoArrivalP95MaxMs ?? 0) >= SOAK_VIDEO_ARRIVAL_MS &&
    !hostDisturbed &&
    !senderDisturbed;
  return {
    hostDisturbed,
    senderDisturbed,
    pathDisturbed,
    disturbed: hostDisturbed || senderDisturbed || pathDisturbed,
  };
}
