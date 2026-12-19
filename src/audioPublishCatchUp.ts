/**
 * 配信側の音声が live から遅れたときに、古いフレームを捨てて追いつく
 *
 * 音声の配信は、読み出したフレームを符号化の出力を待たずに投入する。符号化が実時間に
 * 追いつかなくなると、投入したフレームはキューに溜まり、符号化の出力が返るまでの待ちが
 * 伸びる。映像は `encodeQueueSize` が上限を超えたフレームを捨てて待ちを伸ばさないが
 * (src/createMediaPublisher.ts の processVideoFrames)、音声は同じことをしていなかった。
 * 音声のキューは一度詰まると戻らず、遅れは受信側の基準 (復号の出力 - 送られた TIMESTAMP) を
 * そのまま押し上げ、音声と映像の基準の差を開かせる。
 *
 * 実測 (実リレーへ同じページから配信と購読を行い、メインスレッドを 1 秒止める):
 *
 * - 読み出しの遅れ (読み出した壁時計 - (AudioData.timestamp + 補正)) は 0.7 ms のままで、
 *   フレームは撮った時刻どおりに読めていた
 * - 符号化の遅れ (読み出してから出力が返るまで) は 10 ms から 910 ms へ伸び、負荷を
 *   やめて 10 秒たっても 910 ms のまま戻らなかった
 * - 受信側の音声の基準の遅れは 19 ms から 919 ms へ伸びた (映像は 12 ms のまま)
 *
 * つまり遅れが溜まるのは符号化のキューであり、キューに溜まった分は実時間と同じ速さでしか
 * はけない (出力の速さが実時間と同じため、キューは詰まったまま戻らない)。投入を続ける
 * 限り遅れは減らないため、捨てる以外に live へ戻る道が無い。
 *
 * このクラスは、配信側が足した遅れを
 *
 * - 符号化のキューに溜まっている音声の長さ (投入したまま出力が返っていない分)
 * - いま読んだフレームの読み出しの遅れ (読み出した壁時計 - (timestamp + 補正))
 *
 * の和として観測し、健全時に観測した遅れ (床) から一定を超えたら、読んだフレームを符号化
 * せずに捨てて live へ追いつく。捨てるとキューが減って遅れが下がるため、キューがはければ
 * 投入を再開する。数フレームの穴は Opus の concealment が埋めるため、遅れたまま送り続ける
 * より聴感は良い。
 *
 * 投入を再開する条件は「キューが 1 パケット以下まで減ったこと」である。上限を少し下回った
 * ところで再開すると、キューに残った分がはけないまま次のフレームが入り、捨てるかどうかが
 * 1 フレームごとに往復する。実測では、上限 (60 ms) と 40 ms の間で往復させたところ、投入が
 * 出力のたびに 1 フレームだけになり、出力が入力の半分ずつ減って (opus の 1 パケットは 20 ms の
 * 入力が要る) 音声がほとんど送られなくなった。また、符号化器は 1 パケット分の入力を保持した
 * まま出力を返すため、キューは 0 にはならない。完全に空になるまで待つと、保持された 1 パケットを
 * 出すための入力が入らず、記録を捨てるまでの間 (既定で 5 秒) 音声が送られなくなる。
 *
 * 閾値を絶対値ではなく床からの増加で測るのは、健全時の遅れが環境で決まるためである
 * (実測: 手元の 1 台では 11 ms、4 vCPU の runner では 30〜190 ms)。絶対値で測ると、遅い
 * 環境では健全な状態でも捨て続けることになる。
 *
 * 始めるかどうかは、上限を超えた状態が続いたかで決める。1 フレームの観測だけで始めると、
 * 読み出しがまとめて行われた分でも始まる。実測 (実リレー、メインスレッドを 60 ms 占有して
 * 40 ms 明け渡す負荷を 10 秒) では、上限を超えた状態は 66 回現れ、そのうち 25 回は 1 フレーム
 * で終わった (継続時間は p50 が 1 ms、最長が 18 ms)。負荷の間は、止まっている間に届いた
 * フレームが止まった後にまとめて読まれるため、読み出しの遅れと符号化のキューの和が 53〜71 ms
 * になって上限 (60 ms) をまたぐが、読み出しの遅れはその 1 フレームが遅れているだけで、次に
 * 読むフレームは新しくなっている。この状態で始めると、遅れが減らないまま開始と再開が負荷の
 * 周期 (100 ms) ごとに往復し、捨てた音だけが増える (実測: 開始 69 回、捨てたフレーム 113)。
 *
 * これに対して、符号化が実時間に追いつかなくなった場合は、キューに溜まった分がはけない限り
 * 次のフレームも上限を超え続けるため、状態は数百 ms 以上続く。そのため、始める条件は
 * (1) 上限を超えた状態が `AUDIO_PUBLISH_CATCH_UP_CONFIRM_MS` 続いたこと、(2) 符号化の
 * キューが単独で上限を超えた状態が `AUDIO_PUBLISH_CATCH_UP_QUEUE_CONFIRM_FRAMES` 続いたこと、
 * の 2 つとし、やめた後は `AUDIO_PUBLISH_CATCH_UP_COOLDOWN_MS` は始めない (詳しくは各定数の
 * コメント)。負荷では、キューが単独で上限を超えることが無く (実測: 2600 フレーム中 0 回)、
 * 上限の超過も数 ms で終わるため、どちらの条件も満たさない。
 *
 * もう 1 つ、フレームを捨てるときに効く性質がある。WebCodecs の `AudioEncoder` は、出力する
 * chunk の timestamp を「投入したフレームの timestamp」ではなく「最初のフレームの
 * timestamp + 符号化したサンプル数」で作る (連続した値になる)。そのため、フレームを捨てて
 * 投入に穴が空くと、出力の timestamp は投入したフレームの timestamp より古くなる。実測では、
 * 穴が空いた直後から出力の timestamp が投入と対応しなくなり、キューに溜まっている音声が
 * はけなくなった。LOC TIMESTAMP は送るサンプルの取得時刻でなければならないため、このクラスは
 * 「どの出力がどの投入を覆ったか」を順番 (FIFO) で対応づけ、覆った最初の投入の timestamp を
 * `recordEncodedChunk()` の返り値で呼び出し側へ渡す。
 *
 * 投入したフレームの同一性も順番でしか表せない。`AudioData.timestamp` は同じ値が続くことが
 * あり (配信の実測で 4 回)、timestamp を鍵にすると記録が上書きされて「キューに残っている
 * 長さ」だけが増える。増えた分は出力が返っても減らないため、追いつきをやめる条件
 * (`AUDIO_PUBLISH_CATCH_UP_RESUME_MS` 以下) に永久に届かなくなり、追いつきを始めた後は
 * 1 フレームも符号化されなくなる (実測: 16 秒の配信で 1805 フレーム・14440 ms を捨てたまま
 * 解除されず、音声が送られなくなった)。そのため記録は投入した順の配列で持ち、長さも
 * 記録と同じ操作でだけ増減する。
 *
 * ブラウザ API に依存しない (時刻と値は呼び出し側が渡す)。
 */

/** 音声が遅れたときの追いつき方 */
export type AudioPublishCatchUpPolicy =
  /**
   * 遅れが上限を超えたら、読んだフレームを符号化せずに捨てて live へ追いつく (既定)
   *
   * opus のパケットは独立しており、欠けた区間は受信側の concealment が埋める。会話は
   * 遅れて届くより、数フレーム欠ける方が良い。
   */
  | "drop"
  /**
   * 捨てずに順に符号化して送る
   *
   * 音楽や効果音のように、間引くと内容が壊れる用途で使う。キューに溜まった遅れは戻らない
   * ため、受信側の基準の遅れは増えたままになる (受信側は遅れたまま鳴らす)。
   */
  | "keep";

/**
 * 健全時の遅れが小さく観測されたときに許す、遅れの上限 (ミリ秒)
 *
 * 音声の 1 パケットは 20 ms であり、これは 3 パケット分にあたる。符号化の出力が返るまでに
 * 少なくとも 1 パケットはキューに残るため、健全な状態でも 10〜20 ms の遅れがある。床
 * (健全時の遅れ) を実際より小さく観測しても、上限がこれより下がらないようにする。
 * 実測では、負荷で 100 ms 前後へ伸びた遅れを、この上限で 1 秒未満に床へ戻せた
 */
export const AUDIO_PUBLISH_CATCH_UP_MIN_MS = 60;

/**
 * 健全時の遅れが大きい環境で、そこからさらに許す遅れ (ミリ秒)
 *
 * 床は「今までで最も早く符号化できたとき」であり、環境が悪化したままになると床そのものが
 * 上がる。床からの増加だけを見ると、その状態では追いつきが始まらず遅れが固定されるため、
 * 絶対値の下限 (`AUDIO_PUBLISH_CATCH_UP_MIN_MS`) との大きい方を上限にする
 */
export const AUDIO_PUBLISH_CATCH_UP_GROWTH_MS = 40;

/**
 * 追いつきをやめて投入を再開する、キューに残ってよい音声の長さ (ミリ秒)
 *
 * 音声の 1 パケット分にあたる。符号化器は 1 パケット分の入力を保持したまま出力を返すため、
 * キューは 0 にはならない。1 パケット以下まで減っていれば、残っているのは最も新しい
 * フレームだけであり、遅れは残っていない
 */
export const AUDIO_PUBLISH_CATCH_UP_RESUME_MS = 20;

/**
 * 追いつきを始める前に、上限を超えた状態が続くことを要求する時間 (ミリ秒)
 *
 * 1 フレームの観測だけで始めると、読み出しがまとめて行われた分 (メインスレッドが止まって
 * いる間に届いたフレームを、止まった後に続けて読む) でも始まる。実測では、上限を超えた状態は
 * 66 回現れ、そのうち 25 回は 1 フレームで終わった (継続時間の p50 は 1 ms、最長は 18 ms)。
 * 読み出しの遅れは、そのフレーム 1 つが遅れているだけで、次に読むフレームは新しくなって
 * いるため、1 フレームの超過を追いつきのきっかけにすると、遅れが減らないまま状態だけが
 * 往復する (実測: 開始の間隔の p50 は 100 ms で、負荷の周期と同じ)。
 *
 * これに対して、符号化が実時間に追いつかなくなった場合 (このクラスが追いつくべき状態) は、
 * キューに溜まった分がはけない限り次のフレームも上限を超え続けるため、状態は数百 ms 以上
 * 続く。100 ms は、実測した負荷の超過 (最長 18 ms) より十分に長く、実時間に追いつかない
 * 状態 (キューがはけるまで続く) を待たせない値である
 */
export const AUDIO_PUBLISH_CATCH_UP_CONFIRM_MS = 100;

/**
 * 確認を待たずに読み出しの遅れだけで捨てる上限 (ミリ秒)
 *
 * メインスレッドが 60〜120 ms 止まると、止まっている間に届いた `AudioData` を再開後に
 * まとめて読む。このとき先頭のフレームの読み出しの遅れだけが上限を超えるが、そのフレームを
 * 捨てると 10 ms の穴ができ、続くフレームも穴の前後で符号化器へ渡す音声が不連続になる。
 * 受信側は 100 ms を超える遅着を一括遅着として学習し、短い欠落を補間するため、ここでは
 * 遅れが大きすぎて音声と映像のずれが目立つ場合だけ捨てる。この値は健全時の遅れが小さい
 * 環境に対する下限であり、上限がこれより大きい環境では上限の 2 倍を超えたときに捨てる
 */
export const AUDIO_PUBLISH_CATCH_UP_READ_LAG_LIMIT_MS = 200;

/**
 * 上限を超えた状態が続いているとみなす観測間隔 (ミリ秒)
 *
 * メインスレッドが止まっている間は観測自体が届かない。再開後にまとめて読んだフレームで、
 * 止まる前の超過をそのまま続いていると扱うと、確認時間を満たしたことになり再び捨てる。
 * 1 フレームの間隔 (通常 10〜20 ms) より十分大きく、音声の到着が続いている間は
 * 超えない値を境界にする。実際のフレーム長がこれより長い場合は、その 2 倍を境界にする
 */
export const AUDIO_PUBLISH_CATCH_UP_OBSERVATION_GAP_MS = 50;

/**
 * 符号化のキューが単独で上限を超えた状態が続くことを要求するフレーム数
 *
 * 実時間に追いつかない状態 (このクラスが追いつくべき状態) では、キューに溜まった分は
 * はけないため、次のフレームでもキューは上限を超えたままになる。この経路はその場で
 * 始めてよい。実測 (負荷) では、キューは上限 (60 ms) を超えることが無かった (まとめて
 * 読まれた 6 フレーム分で 0 ms から 60 ms まで増え、次の負荷までにはけて 10 ms に戻った)
 * ため、負荷ではこの経路から始まらない。2 フレームにするのは、1 フレームだけの超過
 * (出力がまとめて返った直後など) で始めないためである
 */
export const AUDIO_PUBLISH_CATCH_UP_QUEUE_CONFIRM_FRAMES = 2;

/**
 * 追いつきをやめた後、次を始めない時間 (ミリ秒)
 *
 * 上限をまたぐたびに始め直すと状態が往復する。実測 (負荷の周期が 100 ms) では開始の間隔が
 * 100 ms から 807 ms に分布した。1 秒は、その最長 (807 ms) より長く、実リレーの E2E が
 * 回復を待つ 30 秒に対して十分に短い。
 *
 * このクールダウンを掛けるのは、遅れが上限を超えた状態が続いたことだけを根拠にする開始
 * (`AUDIO_PUBLISH_CATCH_UP_CONFIRM_MS` の経路) である。符号化のキューが単独で上限を
 * 超え続けている場合は、実時間に追いつかない状態そのものであり、待つと遅れが伸びるため
 * 直ちに始める (`AUDIO_PUBLISH_CATCH_UP_QUEUE_CONFIRM_FRAMES` の経路)
 */
export const AUDIO_PUBLISH_CATCH_UP_COOLDOWN_MS = 1_000;

/**
 * 出力が返らない記録を捨てるまでの時間 (ミリ秒)
 *
 * エンコーダーのエラーなどで出力が返らなかったフレームの記録が残り続けると、記録と
 * 「キューに溜まっている音声の長さ」が増え続ける。符号化の遅れとしても、これを超える
 * 遅れは追いつきの対象であり、記録を残す意味が無い。破棄した区間の長さは残し、
 * 後から届いた出力を対応なしとして扱う
 */
export const AUDIO_PUBLISH_CATCH_UP_PENDING_TIMEOUT_MS = 5_000;

/**
 * 長さの差がこれ未満なら 0 とみなす (ミリ秒)
 *
 * `prunedMs`、`pendingMs`、出力の長さはどれもミリ秒の浮動小数であり、加減算の繰り返しで
 * 0 にならない微小な残差が出る。残差は 1e-15〜1e-13 ms 程度であり、音声の 1 サンプル
 * (48 kHz で約 0.021 ms) より十分小さい 1e-6 ms を 0 とみなす。残差をそのまま残すと、
 * 区間や投入をちょうど覆った出力のあとに 2 つの不具合が出る。
 *
 * - 区間を覆い終えた後の出力が、残差の分だけ区間の先頭を覆うものとして扱われる。区間を
 *   覆った出力は対応なしになるため、本物の出力を捨てることになる (音声が欠ける)
 * - 投入を覆い終えた出力が残差の分だけ記録を消費し、長さが実質 0 の記録が残る。残った
 *   記録には次の出力が当たるため、対応づけられる投入が無いのに timestamp と世代を返す
 *   (呼び出し側は閉じた Subgroup へ送るか、対応の無い出力を送る)
 */
const AUDIO_PUBLISH_CATCH_UP_LENGTH_EPSILON_MS = 1e-6;

/** `AudioPublishCatchUp.recordSendStart()` の入力 */
export interface AudioPublishCatchUpSendStart {
  /**
   * 送る Object の対応づけに使う timestamp (マイクロ秒)
   *
   * `recordEncodedChunk()` が返した「覆った最初の投入の timestamp」を使う。送出の完了は
   * 送信キューの順に返るが、失敗した分を取り違えないよう、対応づけは timestamp で行う
   */
  readonly timestampMicros: number;
  /** 送る Object の LOC TIMESTAMP (Unix epoch ミリ秒) */
  readonly capturedWallClockMs: number;
  /** フレームの長さ (ミリ秒) */
  readonly durationMs: number;
  /** 送信キューへ入れた時刻 (`performance.now()`、ミリ秒) */
  readonly nowMs: number;
}

/** `AudioPublishCatchUp.recordSendComplete()` の入力 */
export interface AudioPublishCatchUpSendComplete {
  /** `recordSendStart()` に渡した timestamp (マイクロ秒) */
  readonly timestampMicros: number;
  /** 送出が完了した時刻 (Unix epoch ミリ秒) */
  readonly completedWallClockMs: number;
}

/** `AudioPublishCatchUp.recordEncodedChunk()` の結果 */
export interface AudioPublishCatchUpChunkResult {
  /**
   * この chunk が覆う最初の投入の timestamp (マイクロ秒)。対応が無ければ null
   *
   * LOC TIMESTAMP には `chunk.timestamp` ではなくこの値を使う。符号化の出力の timestamp は
   * 連続した値であり、フレームを捨てた分だけ投入したフレームの timestamp より古くなる
   * (このファイルの先頭のコメントを参照)。時間で捨てた区間を覆う出力も、覆った
   * 最初の投入を決められないため null になる
   */
  readonly timestampMicros: number | null;
  /**
   * 覆った最初の投入の世代。対応が無ければ null
   *
   * 呼び出し側は、現在の世代と一致するときだけこの chunk を送る。配信を止めた時点で
   * 開いていた Subgroup を閉じた後、止める前に依頼した符号化の出力が届くことがあるため、
   * 世代で選り分ける。時間で捨てた区間を覆う出力も null になる
   */
  readonly generation: number | null;
  /**
   * この chunk が pending の記録から消費した範囲の開始 (マイクロ秒)。pending を消費しなければ
   * null (0 長の出力は消費せずに先頭の位置を返す)
   *
   * 部分消費のあとの出力では、投入の元の先頭 (`timestampMicros`) ではなく残りの先頭になる。
   * 破棄区間を覆う出力では、pending の部分だけを返す (`timestampMicros` と `generation` は
   * 対応を決められないため null になる)。chunk の duration が分からないときの長さの計算と、
   * 末尾の統計に使う
   */
  readonly coveredStartMicros: number | null;
  /**
   * この chunk が pending の記録から消費した範囲の末尾 (マイクロ秒)。pending を消費しなければ
   * null (0 長の出力は消費せずに先頭の位置を返す)
   *
   * 破棄区間を覆う出力では、pending の部分だけを返す。chunk の duration が分からない
   * ときの末尾の計算と、末尾の統計に使う
   */
  readonly coveredEndMicros: number | null;
}

/** 音声の追いつきの観測値 (配信側の統計と devtools に出す) */
export interface AudioPublishCatchUpStats {
  /** 使っている方針 */
  policy: AudioPublishCatchUpPolicy;
  /** 遅れが上限を超えたため符号化せずに捨てたフレームの数 (累積) */
  droppedFrames: number;
  /** 捨てた音声の長さの合計 (ミリ秒、累積) */
  droppedMs: number;
  /** 直近に観測した、配信側が足した遅れ (ミリ秒)。まだ観測していなければ null */
  lagMs: number | null;
  /** 健全時に観測した遅れ (床、ミリ秒)。まだ観測していなければ null */
  floorMs: number | null;
  /** 観測した最大の遅れ (ミリ秒)。まだ観測していなければ null */
  maxLagMs: number | null;
  /** 符号化へ渡したまま出力が返っていない音声の長さ (ミリ秒) */
  pendingMs: number;
  /** 直近に読んだフレームの読み出しの遅れ (ミリ秒) */
  readLagMs: number;
  /** 符号化へ渡したまま出力が返っていないフレームの数 */
  pendingFrames: number;
  /** いま追いつきのために捨てているか */
  catchingUp: boolean;
  /** 追いつきを始めた回数 (累積) */
  catchUpStarts: number;
  /** 送信キューへ入れたまま送信が終わっていない音声の長さ (ミリ秒) */
  sendQueueMs: number;
  /** 送信キューへ入れたまま送信が終わっていないフレームの数 */
  sendQueueFrames: number;
  /**
   * 直近に送信が終わったフレームの、撮ってから送信が終わるまでの遅れ (ミリ秒)。
   * まだ送信が終わっていなければ null
   */
  sendLagMs: number | null;
  /** 観測した送信の遅れの最大 (ミリ秒)。まだ送信が終わっていなければ null */
  maxSendLagMs: number | null;
}

/** 符号化へ渡したフレームの記録 (出力が返るまで持つ) */
interface PendingFrame {
  /** 投入したフレームの `AudioData.timestamp` (マイクロ秒)。同じ値が続くことがある */
  readonly timestampMicros: number;
  /** 残りの先頭 (マイクロ秒)。部分消費すると進む */
  startMicros: number;
  /** 投入の末尾 (マイクロ秒)。部分消費しても変えない */
  readonly endMicros: number;
  /** 符号化を依頼した時点の世代 */
  readonly generation: number;
  /** 読み出した時刻 (`performance.now()`、ミリ秒) */
  readonly readAtMs: number;
  /** 残りの長さ (ミリ秒) */
  readonly durationMs: number;
}

/** 送信キューへ入れたフレームの記録 (送信が終わるまで持つ) */
interface PendingSend {
  /** 送信キューへ入れた時刻 (`performance.now()`、ミリ秒) */
  readonly queuedAtMs: number;
  /** 送る Object の LOC TIMESTAMP (Unix epoch ミリ秒) */
  readonly capturedWallClockMs: number;
  /** フレームの長さ (ミリ秒) */
  readonly durationMs: number;
}

/** `AudioPublishCatchUp.evaluate()` の入力 */
export interface AudioPublishCatchUpFrameInput {
  /** `AudioData.timestamp` (マイクロ秒) */
  readonly timestampMicros: number;
  /**
   * 符号化を依頼した時点の世代 (呼び出し側が持つ値)
   *
   * 出力が返ったときに、依頼した時点の世代と現在の世代を比べて送信の可否を決めるために
   * 使う。`recordEncodedChunk()` が、覆った最初の投入の世代を返す
   */
  readonly generation: number;
  /** 読み出した壁時計 (Unix epoch マイクロ秒) */
  readonly readWallClockMicros: bigint;
  /**
   * TIMESTAMP に足している補正 (マイクロ秒)。まだ決まっていなければ null
   *
   * 呼び出し側が `AudioTimestampClock.appliedMicros` を渡す。これは読み出しの遅れの床で
   * あり、読み出しの遅れはこの値からの増加として測る
   */
  readonly appliedOffsetMicros: bigint | null;
  /** フレームの長さ (マイクロ秒)。分からなければ null */
  readonly durationMicros: number | null;
  /** 読み出した時刻 (`performance.now()`、ミリ秒) */
  readonly nowMs: number;
}

/** `AudioPublishCatchUp.recordEncodedChunk()` の入力 */
export interface AudioPublishCatchUpChunkInput {
  /** 出力された chunk の timestamp (マイクロ秒) */
  readonly timestampMicros: number;
  /**
   * 出力された chunk の長さ (マイクロ秒)。分からなければ null
   *
   * 1 つの出力が複数の投入を覆う (10 ms の `AudioData` を 2 つ読んで 20 ms の opus packet が
   * 出る) ため、覆う範囲の投入まで消費したものとして扱う
   */
  readonly durationMicros: number | null;
  /** 出力された時刻 (`performance.now()`、ミリ秒) */
  readonly nowMs: number;
}

/** `AudioPublishCatchUp` の設定 */
export interface AudioPublishCatchUpOptions {
  /** 追いつき方。既定は "drop" */
  readonly policy?: AudioPublishCatchUpPolicy;
  /** 遅れの上限の下限 (ミリ秒)。既定は `AUDIO_PUBLISH_CATCH_UP_MIN_MS` */
  readonly minMs?: number;
  /** 健全時の遅れからさらに許す遅れ (ミリ秒)。既定は `AUDIO_PUBLISH_CATCH_UP_GROWTH_MS` */
  readonly growthMs?: number;
  /**
   * 追いつきを始める前に、上限を超えた状態が続くことを要求する時間 (ミリ秒)。
   * 既定は `AUDIO_PUBLISH_CATCH_UP_CONFIRM_MS`
   */
  readonly confirmMs?: number;
  /**
   * 追いつきをやめた後、次を始めない時間 (ミリ秒)。既定は
   * `AUDIO_PUBLISH_CATCH_UP_COOLDOWN_MS`
   */
  readonly cooldownMs?: number;
  /** 出力が返らない記録を捨てるまでの時間 (ミリ秒) */
  readonly pendingTimeoutMs?: number;
}

/**
 * 音声の追いつきの判定と観測
 *
 * 配信の音声ごとに 1 つ持つ。読み出したフレームごとに `evaluate()` を呼び、符号化するか
 * どうかを決める。符号化したフレームは `recordEncodedChunk()` で出力と対応づけ、キューに
 * 溜まっている音声の長さを求める。
 */
export class AudioPublishCatchUp {
  private readonly policy: AudioPublishCatchUpPolicy;
  private readonly minMs: number;
  private readonly growthMs: number;
  private readonly confirmMs: number;
  private readonly cooldownMs: number;
  private readonly pendingTimeoutMs: number;

  /**
   * 符号化へ渡したまま出力が返っていないフレーム (投入した順)
   *
   * timestamp を鍵にした `Map` にしないのは、`AudioData.timestamp` が一意ではないためである
   * (このファイルの先頭のコメントを参照)。同じ timestamp のフレームが来ても記録が上書き
   * されず、長さの集計も記録と食い違わない
   */
  private pending: PendingFrame[] = [];
  /** 消費した先頭の位置。配列を詰め直さないために持つ */
  private pendingHead = 0;
  /** 符号化へ渡したまま出力が返っていない音声の長さ (ミリ秒) */
  private pendingMs = 0;
  /**
   * 時間で捨てた区間のうち、まだ出力が覆っていない残り (ミリ秒)
   *
   * `prunePending()` が捨てた記録の長さを積み、`recordEncodedChunk()` が出力の長さの分を
   * 引く。捨てた記録の出力が後から届いても、残りの長さの分は pending を消費せずに
   * 対応なしとして扱う (区間を越えた分だけ pending を消費する)
   */
  private prunedMs = 0;
  /**
   * 送信キューへ入れたまま送信が終わっていないフレーム (対応づけの timestamp ごと)
   *
   * 同じ timestamp のフレームが続くことがあるため、1 つの timestamp に複数の記録を持ち、
   * 完了した順に古い方から消す。1 つの記録に上書きすると、消えた分の長さが引かれないまま
   * `sendQueueMs` に残る (このファイルの先頭のコメントと同じ理由)
   */
  private readonly pendingSends = new Map<number, PendingSend[]>();
  /** 送信キューへ入れたまま送信が終わっていないフレームの数 */
  private pendingSendFrames = 0;
  /** 送信キューへ入れたまま送信が終わっていない音声の長さ (ミリ秒) */
  private pendingSendMs = 0;
  /** 直近に送信が終わったフレームの、撮ってから送信が終わるまでの遅れ (ミリ秒) */
  private lastSendLagMs: number | null = null;
  /** 観測した送信の遅れの最大 (ミリ秒) */
  private maxSendLagMs: number | null = null;
  /** 健全時に観測した遅れ (床、ミリ秒)。下がる方向にだけ動く */
  private floorMs: number | null = null;
  /** 観測した最大の遅れ (ミリ秒) */
  private maxLagMs: number | null = null;
  /** 直近のフレームで観測した、配信側が足した遅れ (ミリ秒) */
  private lastLagMs: number | null = null;
  /** 直近に読んだフレームの読み出しの遅れ (ミリ秒) */
  private lastReadLagMs = 0;
  /** 追いつきのために捨てているか */
  private catchingUp = false;
  /** 上限を超えた状態が始まった時刻 (ミリ秒)。超えていなければ null */
  private overLimitSinceMs: number | null = null;
  /** 直前の evaluate() を呼ばれた時刻 (ミリ秒)。まだ呼ばれていなければ null */
  private lastEvaluateAtMs: number | null = null;
  /** 符号化のキューが単独で上限を超えた状態が続いたフレームの数 */
  private queueOverFrames = 0;
  /** 直近に追いつきをやめた時刻 (ミリ秒)。まだやめていなければ null */
  private resumedAtMs: number | null = null;
  private catchUpStarts = 0;
  private droppedFrames = 0;
  private droppedMs = 0;
  /** 直前に読んだフレームの長さ (ミリ秒)。長さが分からないフレームの代わりに使う */
  private lastFrameDurationMs = 0;

  constructor(options: AudioPublishCatchUpOptions = {}) {
    this.policy = options.policy ?? "drop";
    this.minMs = options.minMs ?? AUDIO_PUBLISH_CATCH_UP_MIN_MS;
    this.growthMs = options.growthMs ?? AUDIO_PUBLISH_CATCH_UP_GROWTH_MS;
    this.confirmMs = options.confirmMs ?? AUDIO_PUBLISH_CATCH_UP_CONFIRM_MS;
    this.cooldownMs = options.cooldownMs ?? AUDIO_PUBLISH_CATCH_UP_COOLDOWN_MS;
    this.pendingTimeoutMs = options.pendingTimeoutMs ?? AUDIO_PUBLISH_CATCH_UP_PENDING_TIMEOUT_MS;
  }

  /**
   * 読み出したフレームを符号化するかを決める
   *
   * @returns true なら符号化する。false なら符号化せずに捨てる (呼び出し側が閉じる)
   */
  evaluate(input: AudioPublishCatchUpFrameInput): boolean {
    const readLagMs = this.readLagMs(input);
    const lagMs = readLagMs + this.pendingMs;
    this.lastReadLagMs = readLagMs;
    this.lastLagMs = lagMs;
    this.maxLagMs = this.maxLagMs === null ? lagMs : Math.max(this.maxLagMs, lagMs);
    this.floorMs = this.floorMs === null ? lagMs : Math.min(this.floorMs, lagMs);

    // 長さが分からないフレームは、直前のフレームと同じ長さとみなす (捨てた長さと
    // キューの長さの集計用)
    const durationMs = this.durationMs(input);
    this.lastFrameDurationMs = durationMs;

    // 出力が返らなかった記録を捨てる (記録が増え続けないようにする)
    this.prunePending(input.nowMs);
    // 送信が終わらなかった記録も同じく捨てる
    this.prunePendingSends(input.nowMs);

    if (this.shouldDrop(lagMs, readLagMs, durationMs, input.nowMs)) {
      this.droppedFrames++;
      this.droppedMs += durationMs;
      return false;
    }

    this.pending.push({
      timestampMicros: input.timestampMicros,
      startMicros: input.timestampMicros,
      endMicros: input.timestampMicros + durationMs * 1_000,
      generation: input.generation,
      readAtMs: input.nowMs,
      durationMs,
    });
    this.pendingMs += durationMs;
    return true;
  }

  /**
   * 符号化の出力を記録し、この chunk が覆う最初の投入の timestamp を返す
   *
   * 出力は 1 つ以上の投入を覆いうる (`AudioData` が 10 ms、opus の packet が 20 ms のように)
   * ため、chunk の長さの分だけ投入を古い方から消費する。`chunk.timestamp` で対応づけないのは、
   * 出力の timestamp が「符号化したサンプル数」から作る連続した値であり、フレームを捨てた
   * 分だけ投入より古くなるためである (このファイルの先頭のコメントを参照)。出力は投入の
   * 順に返るため、順番で対応づける
   *
   * 時間で捨てた区間を覆う出力は、覆った最初の投入を決められない。その場合は
   * `timestampMicros` と `generation` を null にし、区間を越えて消費した pending の範囲だけを
   * `coveredStartMicros` / `coveredEndMicros` として返す
   */
  recordEncodedChunk(input: AudioPublishCatchUpChunkInput): AudioPublishCatchUpChunkResult {
    // 破棄区間を覆う出力は、覆った最初の投入の timestamp と世代を決められない。
    // 区間を越えた分だけ pending を消費し、消費した範囲を返す (末尾の統計が使う)
    if (this.prunedMs > 0) {
      // 出力の長さ (ミリ秒)。長さが分からない出力は、直前に読んだフレームと同じ長さとみなす
      const chunkMs =
        input.durationMicros !== null ? input.durationMicros / 1_000 : this.lastFrameDurationMs;
      const fromPrunedMs = Math.min(chunkMs, this.prunedMs);
      this.prunedMs = Math.max(0, this.prunedMs - fromPrunedMs);
      // 浮動小数の加減算の残差で、区間を覆い終えた後の出力を捨てないようにする
      if (this.prunedMs < AUDIO_PUBLISH_CATCH_UP_LENGTH_EPSILON_MS) {
        this.prunedMs = 0;
      }
      // 区間をちょうど覆ったときの残差を pending の消費として扱わない。扱うと記録を
      // 実質 0 だけ消費して残し、記録が無いのに次の出力へ timestamp と世代を返す
      const remainingMs = chunkMs - fromPrunedMs;
      const covered =
        remainingMs > AUDIO_PUBLISH_CATCH_UP_LENGTH_EPSILON_MS
          ? this.consumePending(remainingMs)
          : null;
      return {
        timestampMicros: null,
        generation: null,
        coveredStartMicros: covered?.startMicros ?? null,
        coveredEndMicros: covered?.endMicros ?? null,
      };
    }

    const first = this.pending[this.pendingHead];
    if (first === undefined) {
      // 対応づけられる投入が無い (配信を始める前の出力、記録を捨てた後など)
      return {
        timestampMicros: null,
        generation: null,
        coveredStartMicros: null,
        coveredEndMicros: null,
      };
    }
    // 消費する長さ。長さが分からない chunk は先頭の記録 1 つ分だけ消費する
    const consumeMs =
      input.durationMicros !== null ? input.durationMicros / 1_000 : first.durationMs;
    const covered = this.consumePending(consumeMs);
    return {
      timestampMicros: first.timestampMicros,
      generation: first.generation,
      coveredStartMicros: covered?.startMicros ?? null,
      coveredEndMicros: covered?.endMicros ?? null,
    };
  }

  /**
   * pending の先頭から指定の長さを消費し、消費した範囲を返す
   *
   * 1 つの投入が 2 つの出力にまたがる場合は、先頭の記録の残りを次に持ち越す。長さが 0
   * (または残差の許容以下) のときは消費せずにその位置を返す (0 長の出力でも覆った位置を
   * 返す)
   */
  private consumePending(lengthMs: number): { startMicros: number; endMicros: number } | null {
    const first = this.pending[this.pendingHead];
    if (first === undefined) {
      return null;
    }
    const startMicros = first.startMicros;
    let endMicros = startMicros;
    let remainMs = lengthMs;
    // 残差 (実測 1e-15 ms 程度) を消費として扱わない。扱うと次の記録をわずかに部分消費し、
    // 覆った範囲の末尾が実際とずれるうえ、長さが実質 0 の記録が残る
    while (remainMs > AUDIO_PUBLISH_CATCH_UP_LENGTH_EPSILON_MS) {
      const frame = this.pending[this.pendingHead];
      if (frame === undefined) {
        // 記録より長い出力 (破棄区間を越えた、配信の停止をまたいだなど)。残りは捨てる
        break;
      }
      // 「投入 1 つ分とほぼ同じ長さ」を部分消費として扱わないよう、比べる側に許容を足す。
      // 部分消費として扱うと、消費しきった記録が長さ 0 で残り、次の出力がそこに当たる
      if (frame.durationMs <= remainMs + AUDIO_PUBLISH_CATCH_UP_LENGTH_EPSILON_MS) {
        endMicros = frame.endMicros;
        this.pendingHead++;
        this.pendingMs -= frame.durationMs;
        remainMs -= frame.durationMs;
        continue;
      }
      // 1 つの投入が 2 つの出力にまたがる場合は、残りを次に持ち越す
      endMicros = frame.startMicros + remainMs * 1_000;
      this.pending[this.pendingHead] = {
        timestampMicros: frame.timestampMicros,
        startMicros: endMicros,
        endMicros: frame.endMicros,
        generation: frame.generation,
        readAtMs: frame.readAtMs,
        durationMs: frame.durationMs - remainMs,
      };
      this.pendingMs -= remainMs;
      remainMs = 0;
    }
    this.compactPending();
    this.pendingMs = Math.max(0, this.pendingMs);
    return { startMicros, endMicros };
  }

  /**
   * 送信キューへ入れたことを記録する
   *
   * 配信側が足す遅れには、符号化のキューだけでなく送信のキューに残っている分も含まれる。
   * 送信の完了は `Publisher.sendObject` の返値であり、WebTransport のストリーム生成と
   * 書き込みの待ち (backpressure) を含む。送信キューは符号化の出力より後ろにあるため、
   * `recordEncodedChunk()` の待ち (`pendingMs`) では見えない (配信側の統計と devtools に
   * 出す計器として測る)。
   */
  recordSendStart(input: AudioPublishCatchUpSendStart): void {
    const send: PendingSend = {
      queuedAtMs: input.nowMs,
      capturedWallClockMs: input.capturedWallClockMs,
      durationMs: input.durationMs,
    };
    const sends = this.pendingSends.get(input.timestampMicros);
    if (sends === undefined) {
      this.pendingSends.set(input.timestampMicros, [send]);
    } else {
      sends.push(send);
    }
    this.pendingSendFrames++;
    this.pendingSendMs += input.durationMs;
  }

  /**
   * 送出が完了したことを記録する
   *
   * 「撮ってから送信が終わるまで」を測る。配信側が足した遅れのうち、受信側の基準の遅れへ
   * そのまま出る値である。対応づけは timestamp で行うため、送信の完了が順不同でもよい
   * (送信の失敗・中断で完了が返らない分は `prunePendingSends()` が捨てる)。同じ timestamp の
   * フレームが続くときは、先に入れた記録 (古い方) から消す
   */
  recordSendComplete(input: AudioPublishCatchUpSendComplete): void {
    const sends = this.pendingSends.get(input.timestampMicros);
    const send = sends?.shift();
    if (sends === undefined || send === undefined) {
      return;
    }
    if (sends.length === 0) {
      this.pendingSends.delete(input.timestampMicros);
    }
    this.pendingSendFrames--;
    this.pendingSendMs = Math.max(0, this.pendingSendMs - send.durationMs);
    const lagMs = input.completedWallClockMs - send.capturedWallClockMs;
    this.lastSendLagMs = lagMs;
    this.maxSendLagMs = this.maxSendLagMs === null ? lagMs : Math.max(this.maxSendLagMs, lagMs);
  }

  /** 観測値 (配信側の統計と devtools に出す) */
  snapshot(): AudioPublishCatchUpStats {
    return {
      policy: this.policy,
      droppedFrames: this.droppedFrames,
      droppedMs: this.droppedMs,
      lagMs: this.lastLagMs,
      floorMs: this.floorMs,
      maxLagMs: this.maxLagMs,
      pendingMs: this.pendingMs,
      readLagMs: this.lastReadLagMs,
      pendingFrames: this.pendingFrames,
      catchingUp: this.catchingUp,
      catchUpStarts: this.catchUpStarts,
      sendQueueMs: this.pendingSendMs,
      sendQueueFrames: this.pendingSendFrames,
      sendLagMs: this.lastSendLagMs,
      maxSendLagMs: this.maxSendLagMs,
    };
  }

  /** 配信のやり直しで観測を消す */
  reset(): void {
    this.pending = [];
    this.pendingHead = 0;
    this.pendingMs = 0;
    this.prunedMs = 0;
    this.pendingSends.clear();
    this.pendingSendFrames = 0;
    this.pendingSendMs = 0;
    this.floorMs = null;
    this.maxLagMs = null;
    this.lastLagMs = null;
    this.lastReadLagMs = 0;
    this.lastSendLagMs = null;
    this.maxSendLagMs = null;
    this.catchingUp = false;
    this.overLimitSinceMs = null;
    this.lastEvaluateAtMs = null;
    this.queueOverFrames = 0;
    this.resumedAtMs = null;
    this.catchUpStarts = 0;
    this.droppedFrames = 0;
    this.droppedMs = 0;
    this.lastFrameDurationMs = 0;
  }

  /**
   * いま符号化せずに捨てるべきか
   *
   * 3 つの規則を持つ。
   *
   * - 読み出しの遅れが非常に大きいフレームは、その場で捨てる。メインスレッドの短い停止で
   *   まとめて読まれた 1 フレームは残し、受信側の一括遅着と補間へ渡す。読み出しの遅れが
   *   `AUDIO_PUBLISH_CATCH_UP_READ_LAG_LIMIT_MS` (または上限の 2 倍) を超える場合は、
   *   待つと音声と映像のずれが目立つため、確認を待たずに捨てる
   * - 符号化のキューに溜まっている音声が上限を超えたら、1 パケット
   *   (`AUDIO_PUBLISH_CATCH_UP_RESUME_MS`) 以下まで減る間は捨て続ける。減る前に再開すると、
   *   キューに残った分がはけないまま次のフレームが入り、捨てるかどうかが往復して音声が
   *   送られなくなる (このファイルの先頭のコメントを参照)
   * - 始めるのは、上限を超えた状態が続いたときだけにする。条件は 2 つある。
   *   符号化のキューが単独で上限を超えた状態が
   *   `AUDIO_PUBLISH_CATCH_UP_QUEUE_CONFIRM_FRAMES` 続いた場合 (実時間に追いつかない
   *   状態であり、キューがはけるまで続く) と、遅れが上限を超えた状態が
   *   `AUDIO_PUBLISH_CATCH_UP_CONFIRM_MS` 続いた場合である。読み出しがまとめて行われると
   *   1 フレームだけ超過することがあり、その場で始めると遅れが減らないまま状態が往復する。
   *   やめた後も `AUDIO_PUBLISH_CATCH_UP_COOLDOWN_MS` は始めない (詳しくは各定数のコメント)
   *
   * やめる条件は「キューが 1 パケット以下」である。長さの集計ではなく記録そのものが
   * 空になったときもやめる (追いつきの間は投入しないため、集計がずれたまま残ると
   * 解除できず、そのまま音声が一切送られなくなる)
   */
  private shouldDrop(lagMs: number, readLagMs: number, durationMs: number, nowMs: number): boolean {
    if (this.policy === "keep") {
      return false;
    }
    // 上限は、健全時の遅れ (床) からの増加と、絶対値の下限の大きい方にする
    const startMs = Math.max(this.minMs, (this.floorMs ?? 0) + this.growthMs);
    // 前回の観測から時間が空いた場合、その間の遅れは分からない。止まる前の超過を
    // 続いていると扱わないよう、確認の途中経過を捨てる。音声が届き続けている通常の
    // 間隔は、フレーム長の 2 倍 (10 ms の入力なら 20 ms) より短い
    const observationGapMs =
      this.lastEvaluateAtMs === null ? Number.POSITIVE_INFINITY : nowMs - this.lastEvaluateAtMs;
    this.lastEvaluateAtMs = nowMs;
    if (observationGapMs > Math.max(AUDIO_PUBLISH_CATCH_UP_OBSERVATION_GAP_MS, durationMs * 2)) {
      this.overLimitSinceMs = null;
    }
    // 上限を超えた状態がいつから続いているかを記録する (始めるかどうかは続いた時間で決める)
    if (lagMs > startMs) {
      this.overLimitSinceMs ??= nowMs;
    } else {
      this.overLimitSinceMs = null;
    }
    // 符号化のキューが単独で上限を超えているか (読み出しの遅れによらない、実時間に
    // 追いつかない状態の証拠)
    // 止まった後にまとめて読んでいる最中は、キューが増えるのが読み出しの速さだけで
    // 決まる。符号化が実時間に追いつかない証拠にするのは、通常の到着間隔で観測した
    // フレームだけにする。まとめて読む間隔 (1 ms 程度) はフレーム長の半分より短い
    const normalCadence =
      observationGapMs >= Math.min(durationMs, AUDIO_PUBLISH_CATCH_UP_OBSERVATION_GAP_MS) / 2;
    this.queueOverFrames = normalCadence && this.pendingMs > startMs ? this.queueOverFrames + 1 : 0;
    if (readLagMs > Math.max(AUDIO_PUBLISH_CATCH_UP_READ_LAG_LIMIT_MS, startMs * 2)) {
      return true;
    }
    if (this.catchingUp) {
      // キューが 1 パケット以下まで減ったら投入を再開する。記録が 1 つも無いときも同じ
      // 扱いにするのは、追いつきの間は投入しないため符号化の出力も返らず、長さの集計が
      // ずれたまま残ると解除できない (音声が一切送られなくなる) ためである。記録が無ければ
      // キューは空であり、続けて符号化へ渡さないと出力も返らない
      if (this.pendingMs <= AUDIO_PUBLISH_CATCH_UP_RESUME_MS || this.pendingFrames === 0) {
        this.catchingUp = false;
        this.resumedAtMs = nowMs;
        // やめた時点から数え直す (続いていた超過をそのまま次の開始の条件に使わない)
        this.overLimitSinceMs = lagMs > startMs ? nowMs : null;
      }
      return this.catchingUp;
    }
    // 始めるには、上限を超えた状態が続いている必要がある
    const queueConfirmed = this.queueOverFrames >= AUDIO_PUBLISH_CATCH_UP_QUEUE_CONFIRM_FRAMES;
    const lagConfirmed =
      this.overLimitSinceMs !== null && nowMs - this.overLimitSinceMs >= this.confirmMs;
    if (!queueConfirmed && !lagConfirmed) {
      return false;
    }
    // 遅れだけが超過している場合 (キューは上限を超えていない) は、やめた直後は始めない。
    // キューが単独で上限を超え続けている場合は実時間に追いつかない状態そのものであり、
    // 待つと遅れが伸びるため直ちに始める
    if (
      !queueConfirmed &&
      this.resumedAtMs !== null &&
      nowMs - this.resumedAtMs < this.cooldownMs
    ) {
      return false;
    }
    this.catchingUp = true;
    this.catchUpStarts++;
    return true;
  }

  /** 読み出した時点の遅れ (ミリ秒)。補正がまだ決まっていなければ 0 */
  private readLagMs(input: AudioPublishCatchUpFrameInput): number {
    const appliedOffsetMicros = input.appliedOffsetMicros;
    if (appliedOffsetMicros === null) {
      return 0;
    }
    const lagMicros =
      Number(input.readWallClockMicros) - input.timestampMicros - Number(appliedOffsetMicros);
    // 補正は読み出しの遅れの床であるため、床より早く読めたフレームの遅れは 0 にする
    return Math.max(0, lagMicros / 1_000);
  }

  /** フレームの長さ (ミリ秒)。分からなければ直前のフレームの長さを使う */
  private durationMs(input: AudioPublishCatchUpFrameInput): number {
    if (input.durationMicros !== null && input.durationMicros > 0) {
      return input.durationMicros / 1_000;
    }
    return this.lastFrameDurationMs;
  }

  /** 符号化へ渡したまま出力が返っていないフレームの数 */
  private get pendingFrames(): number {
    return this.pending.length - this.pendingHead;
  }

  /** 消費した先頭を詰め直す (配列が伸び続けないようにする) */
  private compactPending(): void {
    if (this.pendingHead > 0 && this.pendingHead * 2 >= this.pending.length) {
      this.pending = this.pending.slice(this.pendingHead);
      this.pendingHead = 0;
    }
  }

  /**
   * 出力が返らないままになった記録を捨てる
   *
   * 記録は読み出した順に入るため、古い方から見て残っていれば以降も残っている。
   *
   * 捨てた区間の長さは `prunedMs` に積む。捨てた記録の出力が後から届いても、
   * `recordEncodedChunk()` がその長さの分を対応なしとして消費するため、後ろの記録に
   * 当たらない (破棄区間を越えた分だけ pending を消費する)
   */
  private prunePending(nowMs: number): void {
    const oldestMs = nowMs - this.pendingTimeoutMs;
    while (this.pendingHead < this.pending.length) {
      const frame = this.pending[this.pendingHead];
      if (frame === undefined || frame.readAtMs >= oldestMs) {
        break;
      }
      this.pendingHead++;
      this.pendingMs -= frame.durationMs;
      this.prunedMs += frame.durationMs;
    }
    this.compactPending();
    this.pendingMs = Math.max(0, this.pendingMs);
  }

  /**
   * 送信が終わらないままになった記録を捨てる
   *
   * 送信の失敗や配信の停止で完了が返らない記録が残り続けると、送信のキューに残っている
   * 長さが増え続ける。`prunePending()` と同じ上限を使う。1 つの timestamp に複数の記録が
   * ありうるため、timestamp ごとに古い方から捨てる
   */
  private prunePendingSends(nowMs: number): void {
    const oldestMs = nowMs - this.pendingTimeoutMs;
    for (const [timestampMicros, sends] of this.pendingSends) {
      while (sends.length > 0) {
        const send = sends[0];
        if (send === undefined || send.queuedAtMs >= oldestMs) {
          break;
        }
        sends.shift();
        this.pendingSendFrames--;
        this.pendingSendMs -= send.durationMs;
      }
      if (sends.length === 0) {
        this.pendingSends.delete(timestampMicros);
      }
    }
    this.pendingSendMs = Math.max(0, this.pendingSendMs);
  }
}
