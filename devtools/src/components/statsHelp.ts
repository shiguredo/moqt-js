/**
 * 統計のセクションの (?) から開く説明
 *
 * 画面の文言のため英語で書く。区間と止まりの原因は Record で持ち、区間や原因を足したときに
 * 説明の書き忘れを型で検出する。窓の長さや閾値は統計の実装の定数から埋め込み、説明と
 * 実装がずれないようにする。
 */

import type { SectionHelp } from "./StatsView";
import { LATENCY_SEGMENTS, type LatencySegment } from "../utils/latencyBreakdown";
import {
  AUDIO_JITTER_PEAK_INTERVAL_MS,
  AUDIO_JITTER_STEP_MS,
} from "../../../src/playout/audioJitterEstimator";
import {
  AUDIO_PLAYOUT_DELAY_FLOOR_MS,
  AUDIO_PLAYOUT_ARRIVAL_DELAY_MS,
  PLAYOUT_BASE_DRIFT_CONFIRM_MS,
  PLAYOUT_BASE_DRIFT_MS,
  PLAYOUT_BASE_UNSHARED_RELEASE_MS,
  PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS,
} from "../../../src/playout/timeline";
import {
  AUDIO_CONTEXT_NARROWBAND_SAMPLE_RATES,
  AUDIO_CONTEXT_NOT_RUNNING_WARN_MS,
  CATCH_UP_STUCK_WARN_MS,
  CATCH_UP_WARN_STARTS,
  CATCH_UP_WARN_WINDOW_MS,
  SYNC_PINNED_MIN_MS,
  SYNC_PINNED_TOLERANCE_MS,
  TIMESTAMP_SLOPE_MIN_SAMPLES,
  TIMESTAMP_SLOPE_WARN_MS_PER_SECOND,
  UNSHARED_HOLD_WARN_MS,
} from "../utils/preconditionWarnings";
import { AUDIO_PUBLISH_CATCH_UP_PENDING_TIMEOUT_MS } from "../../../src/audioPublishCatchUp";
import {
  AUDIO_MISS_REASONS,
  AUDIO_PLAYOUT_BOUNDARY_STEP_THRESHOLD,
  MAX_RECENT_AUDIO_MISSES,
  type AudioMissReason,
} from "../../../src/playout/audioPlayoutTimingStats.ts";
import {
  AUDIO_RECEIVE_CATCH_UP_CONFIRM_MS,
  AUDIO_RECEIVE_CATCH_UP_COOLDOWN_MS,
  AUDIO_RECEIVE_CATCH_UP_FLOOR_WINDOW_MS,
  AUDIO_RECEIVE_CATCH_UP_GROWTH_MS,
  AUDIO_RECEIVE_CATCH_UP_JUMP_MS,
  AUDIO_RECEIVE_CATCH_UP_MIN_MS,
} from "../../../src/playout/audioReceiveCatchUp.ts";
import {
  DISPLAY_FPS_WINDOW_MS,
  DISPLAY_STALL_FACTOR,
  MAX_RECENT_LOSS_EVENTS,
  MAX_RECENT_STALLS,
  PLAYOUT_TIMING_PUBLISH_INTERVAL_MS,
  PLAYOUT_TIMING_WINDOW_MS,
} from "../utils/playoutTimingStats";
import { PUBLISH_TIMING_WINDOW_MS } from "../utils/publishTimingStats";
import { HOST_DELAY_WINDOW_MS } from "../utils/hostDelayTracker";
import { STALL_CAUSES, type StallCause } from "../utils/stallAnalysis";

// 分布を求める窓 (秒)
const PLAYOUT_WINDOW_SECONDS = PLAYOUT_TIMING_WINDOW_MS / 1_000;
// 受信側の音声の追いつきが、健全時の遅れ (床) を求める窓 (秒)
const FLOOR_WINDOW_SECONDS = AUDIO_RECEIVE_CATCH_UP_FLOOR_WINDOW_MS / 1_000;
const PUBLISH_WINDOW_SECONDS = PUBLISH_TIMING_WINDOW_MS / 1_000;

/** 分布の表の左上に出す窓の長さと単位 */
export const PLAYOUT_TIMING_CAPTION = `last ${PLAYOUT_WINDOW_SECONDS} s, ms`;
export const PUBLISH_TIMING_CAPTION = `last ${PUBLISH_WINDOW_SECONDS} s, ms`;

/** 別のマシンで時計のずれを含むことの注意 */
const CLOCK_OFFSET_NOTE =
  "Uses the publisher's wall-clock TIMESTAMP (LOC), so the value includes the clock offset when the publisher runs on another machine.";

// subscriber の区間ごとの説明 (latencyBreakdown.ts の区間の定義)
const LATENCY_SEGMENT_DESCRIPTIONS: Record<LatencySegment, string> = {
  arrival:
    "TIMESTAMP to received. Includes publisher encoding and sending, the network path and the relay.",
  hold: "Received to released from the group switch hold.",
  decodeWait: "Released to passed to the decoder (e.g. waiting for decode order).",
  decode: "Passed to the decoder to decoder output.",
  displayWait: "Decoder output to rendered (jitter buffer wait and render cycle).",
  displayLatency: "TIMESTAMP to rendered. The sum of the stages above.",
};

/** 表示の遅延は、それ以外の区間の和になる (表では合計の行にする) */
export const TOTAL_LATENCY_SEGMENT: LatencySegment = "displayLatency";
const LATENCY_STAGE_SEGMENTS = LATENCY_SEGMENTS.filter(
  (segment) => segment !== TOTAL_LATENCY_SEGMENT,
);

/** subscriber の Latency Breakdown */
export const SUBSCRIBER_LATENCY_BREAKDOWN_HELP: SectionHelp = {
  summary: `Latency of each rendered frame, split into stages. p50 / p95 / max over the last ${PLAYOUT_WINDOW_SECONDS} s (ms).`,
  formula: `${LATENCY_STAGE_SEGMENTS.join(" + ")} = ${TOTAL_LATENCY_SEGMENT}`,
  items: LATENCY_SEGMENTS.map((segment) => ({
    term: segment,
    description: LATENCY_SEGMENT_DESCRIPTIONS[segment],
  })),
  notes: [
    "The sum holds for each frame. Percentiles of the stages do not add up.",
    `arrival and displayLatency: ${CLOCK_OFFSET_NOTE}`,
    "For delays inside the publisher, see the publisher's Latency Breakdown.",
  ],
};

/** publisher の Latency Breakdown */
export const PUBLISHER_LATENCY_BREAKDOWN_HELP: SectionHelp = {
  summary: `Delay inside the publisher. p50 / p95 / max over the last ${PUBLISH_WINDOW_SECONDS} s (ms).`,
  items: [
    {
      term: "encode",
      description: "Frame read to encoder output. Includes waiting in the encoder queue.",
    },
    {
      term: "send",
      description:
        "Encoder output to sendObject completion (written to the WebTransport stream). Includes moqt-js send queueing and WebTransport backpressure.",
    },
    {
      term: "encodeQueueDrops",
      description:
        "Frames dropped without encoding because the encoder queue exceeded its limit. Cumulative since publishing started.",
    },
  ],
  notes: ["The subscriber's arrival is encode + send + the network path and the relay."],
};

/** subscriber の Decoding Pipeline */
export const DECODING_PIPELINE_HELP: SectionHelp = {
  summary: "How received video Objects reach the decoder. Cumulative since subscribing started.",
  items: [
    { term: "chunksCreated", description: "EncodedVideoChunks created from received Objects." },
    { term: "chunksDecoded", description: "Chunks passed to the decoder." },
    {
      term: "chunksSkipped",
      description: "Chunks not decoded because the decoder was not configured.",
    },
    {
      term: "staleFramesDropped",
      description:
        "Frames not decoded because they belong to a Group older than the one being decoded, or are duplicate or late.",
    },
    {
      term: "missingReferenceFramesDropped",
      description:
        "Frames not decoded while waiting for a keyframe, because a frame they reference is missing.",
    },
    { term: "decodeErrors", description: "Errors from the video and audio decoders." },
  ],
};

/**
 * subscriber の A/V Sync
 *
 * 遅延の内訳は「表示の遅れがどこで生じているか」を分けて見るためのものである。
 * 音声と映像で同じ項目を出し、比べて改善できるようにする。
 */
export const AV_SYNC_HELP: SectionHelp = {
  summary:
    "How the presentation time of each track is decided, and whether the two tracks are treated as one clock. The presentation time is TIMESTAMP + baseDelayMs + jitterDelayMs (at least targetLatencyMs), and the leading track is delayed further by syncExtraDelayMs to keep the two presentation times within the deadband.",
  formula:
    "presentationDelayMs = baseDelayMs + max(jitterDelayMs, targetLatencyMs) + syncExtraDelayMs",
  items: [
    {
      term: "skewMs",
      description:
        "Difference between the latest independent presentation estimates (ms). Positive means video is behind audio. Uses a rendered audio block start and the estimated video presentation time; a short loss can leave the last real audio sample in this metric.",
    },
    {
      term: "audioOutputPosition",
      description:
        "Current audio output evidence: real for a rendered sample with a known media time, concealed for a short estimate from predicted audio, or - if unknown.",
    },
    {
      term: "audioOutputSkew",
      description:
        "Audio and video media-time difference at the estimated presentation time of the last video frame (ms). Positive means video is behind. The label shows the audio evidence used for that pairing, not the current audio position. This is not a physical speaker or display measurement.",
    },
    {
      term: "audioPlayoutCorrectionMs",
      description:
        "Smoothed difference between the AudioContext reservation converted through its output clock and the target captured when reserving it (ms). Used to align the audio and video presentation targets. Fallback clock samples do not update it; it expires after 1 s without a valid output-clock sample. Unreported device buffering and acoustic output latency are not measured.",
    },
    {
      term: "baseDelayMs",
      description:
        "Minimum of (decoder output wall clock - TIMESTAMP) over the window, per track (ms). Includes the clock offset between the publisher and this machine, and the minimum path and decode delay.",
    },
    {
      term: "jitterDelayMs",
      description: `Jitter buffer delay of the track (ms). Audio adds the measured output lead to the larger of two jitter estimates: the recent arrival jitter percentile, which alone never raises the delay above ${AUDIO_PLAYOUT_ARRIVAL_DELAY_MS} ms, and the recurring late-arrival estimate (peakJitterMs), which can raise it further. The floor is ${AUDIO_PLAYOUT_DELAY_FLOOR_MS} ms. This is the timeline estimate; Audio Playback shows the budget applied to its scheduling mode. Video uses the recent jitter percentile that keeps late frames within the budget.`,
    },
    {
      term: "syncExtraDelayMs",
      description:
        "Extra delay the A/V sync added to this track (ms). The leading track gets the extra so that both presentation times stay within the deadband; it is recomputed from current arrivals and audio reservations. When the track timelines cannot share their bases, it is released at the decay rate.",
    },
    {
      term: "presentationDelayMs",
      description:
        "TIMESTAMP to presentation (ms). - while the track is not using its TIMESTAMP (not observed yet, or its clock is out of range), in which case it is played by arrival instead.",
    },
    {
      term: "baseDifferenceMs",
      description:
        "baseDelayMs of the audio minus that of the video (ms). The A/V sync is driven by this difference, so it is the amount one track has to be delayed for the other.",
    },
    {
      term: "baseDifferenceRecentMs",
      description:
        "The same difference taken from the shorter (2 s) window of baseDelayMs (ms). The drift decision is driven by this value, because it reacts first. The gap to baseDifferenceMs is how much the path and the decoding are disturbed right now.",
    },
    {
      term: "baseDifferenceDeviationMs",
      description: `How far baseDifferenceRecentMs is from the level it settled at (ms). - until a level is taken. Reaching ${PLAYOUT_BASE_DRIFT_MS} ms and staying there for ${PLAYOUT_BASE_DRIFT_CONFIRM_MS / 1_000} s stops sharing the bases, unless the movement is a step (see baseDriftMsPerSecond).`,
    },
    {
      term: "sharingBases",
      description:
        "Whether both tracks are treated as one clock. false while one of them is not observed yet, when the difference cannot be compensated within the delay cap, or when the difference keeps moving.",
    },
    {
      term: "unsharedReason",
      description:
        "unobserved: a base or a delay is not decided yet. difference: the base difference is larger than the delay cap. drift: the base difference keeps moving, which is a TIMESTAMP clock offset (e.g. the audio timestamp drift) rather than a path delay. hold: the decision to stop sharing is kept for a while so that the threshold (which moves with the jitter buffer delay) cannot make it flap.",
    },
    {
      term: "baseDriftMsPerSecond",
      description: `Movement of baseDifferenceRecentMs over the recent window (ms/s). A movement larger than the drift limit (${PLAYOUT_BASE_DRIFT_MS} ms) that keeps moving is a TIMESTAMP clock offset rather than a path delay, and it stops sharing the bases. A step is judged at once; a movement that appears only in the short window is waited for (an arrival or decoding disturbance can move it too).`,
    },
    {
      term: "baseUnsharedReturnMs",
      description: `How long the release condition of the hold has continued (ms). - while it is not met. When it reaches ${PLAYOUT_BASE_UNSHARED_RELEASE_MS} ms while unsharedReason is hold, the bases are shared again without waiting for the hold to expire.`,
    },
    {
      term: "targetLatencyMs",
      description:
        "targetLatency resolved from the catalog (ms). Total latency target from when the content entered the encoder to display. Unset or unusable when -. The base delay (from TIMESTAMP to the decoded output) is subtracted from it.",
    },
    {
      term: "targetLatencyLimitedMs",
      description:
        "Amount of targetLatency that did not fit in the delay cap (ms). The target that remains after the cap is targetLatencyMs - targetLatencyLimitedMs; the actual total latency is larger when the jitter buffer delay or the base delay is larger. The base delay (from TIMESTAMP to the decoded output) is already included in targetLatencyMs.",
    },
    {
      term: "audioClockFallback",
      description:
        "Whether the audio playout falls back to AudioContext.currentTime because getOutputTimestamp() is not available. The audio is then scheduled without the output latency, so it plays later than the target.",
    },
  ],
  notes: [
    `baseDelayMs: ${CLOCK_OFFSET_NOTE}`,
    "The two tracks are delayed independently while sharingBases is true. Within the deadband neither track follows the jitter buffer delay of the other.",
    "Both tracks are played by arrival while unsharedReason is drift or difference, which keeps the A/V skew at the difference of the two delays instead of the base difference.",
  ],
};

/**
 * subscriber の Warnings
 *
 * 前提から外れた状態だけを出す。どれも「この 1 週間で入れた判断」の前提が崩れたことを示し、
 * 見直す判断と、判定に使った計器の値を一緒に出す。閾値は実装の定数から埋め込む。
 */
export const SUBSCRIBER_WARNINGS_HELP: SectionHelp = {
  summary:
    "States where the assumptions behind the A/V sync and playout decisions no longer hold, judged from the counters and delays that are already shown below. Empty when nothing is out of range. How to re-measure and what to reconsider is written in docs/AV_SYNC_DECISIONS.md.",
  items: [
    {
      term: "syncExtraDelayPinnedAtLimit",
      description: `syncExtraDelayMs stayed within ${SYNC_PINNED_TOLERANCE_MS} ms of the compensation budget (base difference up to ${PLAYOUT_MAX_COMPENSATED_DIFFERENCE_MS} ms, plus the known buffer and audio output differences) for ${SYNC_PINNED_MIN_MS / 1_000} s or more. The difference between the two tracks is larger than the limit, so the rest is left as A/V skew. Reconsider the limit, or the TIMESTAMP clock of the track with the larger baseDelayMs.`,
    },
    {
      term: "unsharedHoldContinues",
      description: `unsharedReason stayed hold for ${UNSHARED_HOLD_WARN_MS / 1_000} s or more. The early release (the difference returned for ${PLAYOUT_BASE_UNSHARED_RELEASE_MS} ms) did not happen, so the bases were not shared for that long. Reconsider the hold, or why the difference keeps moving or stays out of range.`,
    },
  ],
  notes: [
    "The two checks are independent. A pinned compensation means the tracks share one clock but the difference cannot be compensated; a long hold means they do not share one clock.",
    "Both are judged every second from avSync, so a warning appears while the state continues and disappears within a second after it ends.",
  ],
};

/** publisher の Warnings */
export const PUBLISHER_WARNINGS_HELP: SectionHelp = {
  summary:
    "States where the assumptions behind the audio TIMESTAMP correction and the catch-up decision no longer hold, judged from the counters that are already shown below. Empty when nothing is out of range. How to re-measure and what to reconsider is written in docs/AV_SYNC_DECISIONS.md.",
  items: [
    {
      term: "timestampOffsetKeepsMoving",
      description: `The slope of the audio TIMESTAMP offset stayed at ${TIMESTAMP_SLOPE_WARN_MS_PER_SECOND} ms/s or more (over samples of at least ${TIMESTAMP_SLOPE_MIN_SAMPLES}). The audio clock and the wall clock do not tick at the same rate, so the correction has to follow the movement and the receiver sees the base difference moving. Reconsider how much of the movement is treated as a clock drift (the rise limit and the rise hold), or the audio clock itself.`,
    },
    {
      term: "catchUpKeepsStarting",
      description: `Audio catch-up started ${CATCH_UP_WARN_STARTS} times or more in ${CATCH_UP_WARN_WINDOW_MS / 1_000} s. Each start drops the queued audio down to one packet, so the encoder is not keeping real time. Reconsider the catch-up thresholds, or whether dropping is the right policy for this content (audioCatchUp).`,
    },
    {
      term: "catchUpDoesNotEnd",
      description: `Audio catch-up kept going for ${CATCH_UP_STUCK_WARN_MS / 1_000} s or more while still dropping frames. Records of frames with no encoder output are dropped after ${AUDIO_PUBLISH_CATCH_UP_PENDING_TIMEOUT_MS / 1_000} s, so the queued audio must fall to one packet by then; if it does not, the state cannot clear and no audio is sent. Check that pendingMs agrees with pendingFrames, and that the encoder is producing output.`,
    },
  ],
  notes: [
    "All of these are judged every second from audio.timestampOffset and audio.catchUp, so a warning appears while the state continues and disappears within a second after it ends.",
    "The offset slope is the raw observation (read wall clock - AudioData.timestamp), not the applied correction. A slope away from 0 means the correction keeps moving.",
  ],
};

/** subscriber の Playback Timing */
export const PLAYOUT_TIMING_HELP: SectionHelp = {
  summary: `Video frame timing and A/V startup. Distributions are p50 / p95 / max over the last ${PLAYOUT_WINDOW_SECONDS} s (ms). Max gaps end in this window but may start earlier. Pending time measures a gap still in progress. Counters are cumulative since subscribing started.`,
  items: [
    {
      term: "arrivalJitter",
      description:
        "Arrival time minus TIMESTAMP, relative to the minimum in the window. Not affected by clock offset. Includes frames replayed from the relay cache.",
    },
    {
      term: "arrivalLatency",
      description:
        "Arrival wall clock minus TIMESTAMP, for every received frame. Includes frames replayed from the relay cache that are not drawn, so it can be much larger than latency right after subscribing.",
    },
    {
      term: "latency",
      description:
        "TIMESTAMP to rendered, for frames actually drawn. Same as displayLatency in the Latency Breakdown.",
    },
    {
      term: "decodeTime",
      description: "Passed to the decoder to decoder output.",
    },
    { term: "displayInterval", description: "Interval between rendered frames." },
    {
      term: "firstObjectAtMs / firstOutputAtMs / caughtUpAtMs / firstDisplayAtMs",
      description:
        "First video Object, decoder output, live boundary crossed (or no boundary), and canvas draw. Times are ms since page time origin, not durations. A dash means not observed.",
    },
    {
      term: "firstSharedAtMs / sharingSinceMs / sampledAtMs",
      description: `First shared audio and video bases, start of the current run of shared samples, and latest observation (shared or not). All are ms since page time origin, sampled every ${PLAYOUT_TIMING_PUBLISH_INTERVAL_MS} ms.`,
    },
    {
      term: "arrivalMaxGapMs / arrivalPendingMs",
      description:
        "Longest completed gap between video Object arrivals before ordering, including relay cache replay, and time since the last arrival (ms). A dash means no completed gap in the window or no arrival yet, respectively.",
    },
    {
      term: "displayMaxGapMs / displayPendingMs",
      description:
        "Longest completed gap between canvas draws and time since the last draw (ms). A dash means no completed gap in the window or no draw yet, respectively.",
    },
    {
      term: "displayFps",
      description: `Frames rendered in the last ${DISPLAY_FPS_WINDOW_MS / 1_000} s.`,
    },
    {
      term: "displayStalls",
      description: `Display intervals longer than ${DISPLAY_STALL_FACTOR}x the frame interval.`,
    },
    { term: "displayStallMs", description: "Total duration of those display intervals (ms)." },
    {
      term: "displayQueueDrops",
      description: "Frames dropped because the display queue overflowed.",
    },
    {
      term: "playoutDelayMs",
      description:
        "Current playout delay of the jitter buffer (ms). - while the jitter buffer is not active.",
    },
    {
      term: "lateFramesDropped",
      description:
        "Frames not presented because they missed their display time or another frame was chosen for the same display period.",
    },
  ],
  notes: [
    `latency, arrivalLatency: ${CLOCK_OFFSET_NOTE}`,
    "arrivalLatency and arrivalJitter include frames replayed from the relay cache, which are not drawn. latency and the Latency Breakdown use only drawn frames.",
  ],
};

/** 鳴らさなかった理由ごとの説明 (src/playout/audioPlayoutTimingStats.ts の理由の定義) */
const AUDIO_MISS_REASON_DESCRIPTIONS: Record<AudioMissReason, string> = {
  backlog:
    "The sound was dropped because the playout was too far behind (the queued sounds exceeded the delay plus the backlog limit).",
  staleMedia:
    "Out-of-order audio did not fit in any still-writable gap. It was not appended after newer media.",
  catchUp:
    "The sound was not played because it was received from the relay cache before the subscription caught up. Decoded but skipped on purpose.",
  error: "Playing the sound failed (stretch, concealment or scheduling threw).",
  stopped:
    "The sound was already scheduled but had not started when the playback stopped (toggle off, unsubscribe, panel removal). Closing the AudioContext cut it.",
};

/** subscriber の Audio Playback の Timing */
export const AUDIO_PLAYOUT_TIMING_HELP: SectionHelp = {
  summary: `Timing of received audio. The playout time comes from the LOC TIMESTAMP, the arrival is when the decoded AudioData reached the subscriber, and the start is when the sound was scheduled on the AudioContext clock. Distributions are p50 / p95 / max over the last ${PLAYOUT_WINDOW_SECONDS} s (ms).`,
  formula: "lateness = start - target, slack = target - arrival, startDelay = start - arrival",
  items: [
    {
      term: "slack",
      description:
        "target - arrival (ms). How much earlier the sound arrived than its playout time; negative means it arrived after its playout time (it could not make it).",
    },
    {
      term: "startDelay",
      description: "start - arrival (ms). How long after the arrival the sound starts.",
    },
    {
      term: "lateness",
      description:
        "start - target (ms). How much later than the playout time the sound starts; 0 means on time. Late audio can still play if it advances the media position. Reordered audio must fit a still-writable gap.",
    },
    {
      term: "receiveDelayMs / maxReceiveDelayMs",
      description:
        "Wall clock at the arrival minus the LOC TIMESTAMP of the audio Object (ms): the last sound and the largest since subscribing started. Read it next to the publisher's catchUp.sendLagMs to tell the delay inside the publisher from the delay of the network path and the relay. It is measured when the receiving callback runs, so it also includes how long the main thread of this page was stopped (see stallCount / stallMs). - while no Object with a wall-clock TIMESTAMP has arrived.",
    },
    {
      term: "lastTargetMs / lastArrivalMs / lastStartMs",
      description:
        "The three times of the last sound that was played, on the performance.now() axis (ms). lastTargetMs is - while the playout time cannot be decided.",
    },
    {
      term: "playedFrames / playedMs",
      description:
        "Sounds scheduled to play, and their total length after the stretch (cumulative). Includes the sounds played by arrival.",
    },
    {
      term: "repairScheduledFrames / repairRejectedFrames / repairRejectedMs",
      description:
        "Out-of-order sounds scheduled inside an existing gap, and the count and duration rejected by the AudioWorklet. Scheduled does not mean rendered.",
    },
    {
      term: "arrivalPlannedFrames",
      description:
        "Sounds played by arrival because their playout time could not be used (no wall-clock TIMESTAMP, the jitter buffer is off, or the track clock is not shared with the video). They are planned to start a small fixed delay after the arrival, so startDelay stays small. With slackMs / latenessMs showing -, the timeline is not deciding the playout time.",
    },
    {
      term: "stretchUnavailableFrames",
      description:
        "Sounds played at a sample rate unsupported by time stretch and concealment, such as 24, 22.05, 88.2 or 96 kHz. The analysis supports 8, 16, 32 and 48 kHz filters plus conversion of the analysis signal for 44.1 kHz; the original audio keeps its sample rate. Unsupported audio is played without compression or concealment. 0 means the rate is supported, but processing still depends on waveform correlation.",
    },
    {
      term: "sampleRateMismatchFrames",
      description:
        "Decoded frames whose sample rate differs from the AudioContext sample rate, cumulative. When the two differ, the AudioWorklet resamples the continuous PCM with linear interpolation. This counter identifies the resampling condition; it does not measure waveform damage or audible clicks. 0 means the rates match. boundaryStepCount measures the rendered output, after resampling.",
    },
    {
      term: "contextSampleRate / decodedSampleRate",
      description:
        "Sample rate (Hz) of the latest AudioContext and of the latest decoded AudioData. - before the first sound is handled. Chromium's Opus decoder returns 48 kHz regardless of the configured rate. The subscriber also creates a 48 kHz AudioContext for Opus, even when the Catalog samplerate is 44100, so the values normally match.",
    },
    {
      term: "mediaIntervalCount",
      description:
        "Consecutive audio reservations with comparable media timestamps. The first sound, ambiguous timestamps, overlaps and clock or format changes are excluded. If this count is zero, the two gap counters below cannot distinguish missing media from late delivery.",
    },
    {
      term: "mediaGapCount / mediaGapMs",
      description:
        "Forward gaps in media timestamps when a new sound was scheduled: count and total missing media time (ms), even if output stayed continuous. These are not lost packet counts. DTX, dropped audio and gaps later filled by reordered audio can all contribute.",
    },
    {
      term: "lateReservationGapCount / lateReservationGapMs",
      description:
        "Gaps in the playback schedule despite continuous media timestamps: count and total duration (ms) before concealment. They can reflect delivery, decoding or scheduling delays. They exclude start times pushed later during handoff. See gapMs for silence left after concealment.",
    },
    {
      term: "gapCount / gapMs / gapMaxMs",
      description:
        "Intervals the AudioWorklet rendered without real or concealed samples: the count, total duration and longest duration, in ms. The metrics exclude silence before the first sound. They include DTX, outages and silence after a stream ends, so they do not measure speech interruptions alone. An ongoing gap can increase its duration and maximum without increasing the count.",
    },
    {
      term: "lateStartCount / lateStartMaxMs",
      description:
        "Times the reserved start time was already in the past when the PCM was handed to the AudioWorklet, and the longest lateness ever seen (ms). When the start time is that close, it is pushed to currentTime + 3 ms and the Worklet joins the shifted samples at the output, so an overlap does not happen; a value above 0 is the evidence that the main thread was late while reserving. Only overtakes are counted, so a push caused just by the 3 ms lead is not included; read pushStartCount / pushStartMaxMs for every push. 0 is expected.",
    },
    {
      term: "pushStartCount / pushStartMaxMs",
      description:
        "Times the reserved start time was pushed to currentTime + 3 ms, and the longest push (ms). Includes pushes caused only by the 3 ms lead, which lateStartCount does not count. The first 2 ms are faded in. A provisional tail fade is cancelled only when a contiguous successor is reserved in time; otherwise the tail fades to zero. Inspect the captured waveform to assess the resulting boundary.",
    },
    {
      term: "boundaryStepCount / boundaryStepMax",
      description: `Count of output boundaries where the rendered PCM step exceeds ${AUDIO_PLAYOUT_BOUNDARY_STEP_THRESHOLD}, and the maximum step in sample amplitude. Measured after resampling. Normal audio can exceed this threshold; use a waveform recording to check for audible clicks.`,
    },
    {
      term: "drainPlayedMs / drainCutMs / drainWaitedMs / drainRequestedMs",
      description:
        "Result of the last drain, in ms: reserved sound played while waiting, sound remaining at the wait limit, time waited, and the requested wait limit. A repair without a confirmed acceptance is not counted as played or cut. drainCutMs matches the increase of missedByReason.stopped. - before the first stop.",
    },
    {
      term: "targetMs / jitterMs / peakJitterMs / outputLeadMs",
      description: `The configured buffering target for the current scheduling mode, recent arrival jitter (percentile over the last 2 s), recurring late-arrival estimate and output-clock lead (ms). peakJitterMs uses the weighted 95th percentile of peak lateness in ${AUDIO_JITTER_PEAK_INTERVAL_MS} ms intervals over roughly 30 s. Repeated delays can raise it sooner. When two recent stalls each end in a burst that returns to the previous delay level, the smaller of the two delays sets a temporary minimum. It rounds up in ${AUDIO_JITTER_STEP_MS} ms steps (1 ms steps at or below ${AUDIO_JITTER_STEP_MS} ms). Shared audio uses at least ${AUDIO_PLAYOUT_DELAY_FLOOR_MS} ms and goes above ${AUDIO_PLAYOUT_ARRIVAL_DELAY_MS} ms only when peakJitterMs plus the output lead requires it; audio-only playout uses ${AUDIO_PLAYOUT_DELAY_FLOOR_MS} ms. A resynchronization can temporarily reduce actual depth while it recovers. This target does not report that transient depth. Output lead is unknown without a valid output timestamp. Total capture-to-output delay also includes delivery and queued audio.`,
    },
    {
      term: "stallCount / stallMs / overlappedArrivals",
      description: `Long tasks of the main thread in the last ${HOST_DELAY_WINDOW_MS / 1_000} s (tasks of 50 ms or more), their total ms, and the audio arrivals whose wait happened to span one of them. A long task blocks the callbacks of this same page, so an arrival is never observed inside the stall; the first arrival after the stall is the one that waited during it. The arrival time of an audio Object is read when its callback runs, so receiveDelayMs includes this host delay as well as the network path and the relay. 0 while the browser does not report long tasks.`,
    },
  ],
  notes: [
    "Start times map scheduled AudioContext positions onto the output clock using getOutputTimestamp() when available. Fallback uses currentTime and performance.now(); check A/V Sync audioClockFallback for the active mapping. These are timing estimates, including the mapped AudioContext output position when available. DevTools uses direct AudioContext output; physical speaker output is not measured.",
    "Only the subscriber's own pipeline is measured. A sound that never arrives or never gets decoded does not appear here (compare audio.objectsReceived / chunksDecoded with audio.playoutTiming.playedFrames).",
  ],
};

/** subscriber の Audio Output (AudioContext と出力機器) の診断 */
export const AUDIO_OUTPUT_HELP: SectionHelp = {
  summary:
    "State, sample rate and latency estimates of the AudioContext that plays the received audio directly. Compare output device latency with network and scheduled playout delays when diagnosing slow playback.",
  items: [
    {
      term: "contextState",
      description:
        "State of the AudioContext: suspended, running or closed. - while no AudioContext exists (before the first Play Audio and after it is stopped). Scheduled sounds do not play while the context is suspended, and the playback toggle does not resume it automatically, so a suspend caused by a Bluetooth connection change, an output device change or an interruption stays until playback is toggled again.",
    },
    {
      term: "contextStateChanges",
      description: `statechange events since the subscription started (cumulative). Above 0 means the context left or re-entered running while this page was playing, for example a Bluetooth connection change, an output device change or an interruption. The warning audioContextNotRunning appears when playback is enabled and the context stays out of running for ${AUDIO_CONTEXT_NOT_RUNNING_WARN_MS / 1_000} s.`,
    },
    {
      term: "contextSampleRate",
      description: `Sample rate (Hz) the AudioContext was created with. Playback requests a rate matching the decoded audio; if that context cannot be created, it falls back to the browser's device-default rate. The warning audioContextNarrowband appears at ${AUDIO_CONTEXT_NARROWBAND_SAMPLE_RATES.join(" or ")} Hz. This value does not measure the physical output device's sample rate.`,
    },
    {
      term: "baseLatencyMs",
      description:
        "AudioContext.baseLatency in milliseconds: processing delay from the context to the audio subsystem. This is separate from network and playout queue delays.",
    },
    {
      term: "outputLatencyMs",
      description:
        "AudioContext.outputLatency in milliseconds: the browser's estimate of output device latency. - when unavailable or playback is stopped. This is an estimate, not a physical loopback measurement.",
    },
  ],
  notes: [
    "The AudioContext sample rate is fixed when the context is created. If it does not match the decoded frames, the warning audioSampleRateMismatch appears together with sampleRateMismatchFrames in Audio Playback Timing (A1 in docs/AUDIO_GLITCH_CAUSES.md).",
    "Playback connects directly to AudioContext.destination. Its output timestamp and selected output device refer to the same output path. Device latency is reported separately from received and scheduled audio metrics.",
  ],
};

/** subscriber の Audio Playback の Catch-up */
export const AUDIO_PLAYOUT_CATCH_UP_HELP: SectionHelp = {
  summary: `Catch-up of received audio. When the decoded output keeps arriving later than its LOC TIMESTAMP, the decoder is holding the sounds it has not output yet, and it drains them no faster than real time, so the lag stays. The receiver rebuilds the decoder to throw that queue away. The decision uses decodeLagMs, the part of the lag that the decoder itself adds, rather than the raw lagMs (ms).`,
  formula: `lag = (performance.timeOrigin + arrival) - AudioData.timestamp, decodeLag = lag - inputLag - intentionalDelay, limit = max(${AUDIO_RECEIVE_CATCH_UP_MIN_MS} ms, floor + ${AUDIO_RECEIVE_CATCH_UP_GROWTH_MS} ms)`,
  items: [
    {
      term: "decodeLagMs",
      description:
        "The lag the decoder itself adds (ms): the raw lag of the last decoded sound (lagMs) minus the input lag of the Object measured at the receiving entry and the intentional pre-decode delay. This is the value the catch-up decision compares with limitMs. - until a decoded sound is observed.",
    },
    {
      term: "lagMs",
      description:
        "The raw lag of the last decoded sound (ms), measured as performance.timeOrigin + arrival - AudioData.timestamp. Shown for reference; it includes the delay of the network path and the relay, which rebuilding the decoder cannot remove.",
    },
    {
      term: "floorMs",
      description: `The healthy decode lag (the smallest decodeLagMs in the last ${FLOOR_WINDOW_SECONDS} s, ms). The healthy lag of the environment is included (measured: 18-19 ms on a local machine, around 116 ms on a loaded CI runner).`,
    },
    {
      term: "maxLagMs",
      description: "The largest raw lag (lagMs) observed since subscribing started (ms).",
    },
    {
      term: "limitMs",
      description: `The decode lag allowed now (ms). The larger of ${AUDIO_RECEIVE_CATCH_UP_MIN_MS} ms (3 packets) and floorMs + ${AUDIO_RECEIVE_CATCH_UP_GROWTH_MS} ms (2 packets).`,
    },
    {
      term: "catchingUp",
      description:
        "decodeLagMs has stayed above limitMs since the last rebuild. While it stays above, the decoder is rebuilt again every " +
        `${AUDIO_RECEIVE_CATCH_UP_COOLDOWN_MS} ms.`,
    },
    {
      term: "catchUpStarts",
      description:
        "Times the decoder was rebuilt (cumulative). Each rebuild throws the sounds queued in the decoder away.",
    },
    {
      term: "skippedFrames / skippedMs / lastSkippedMs",
      description:
        "Sounds thrown away by the rebuild (cumulative), estimated from the jump of the timestamps of the decoded output: a jump longer than one sound means the sounds in between were thrown away.",
    },
  ],
  notes: [
    `The decision uses decodeLagMs, not lagMs. A catch-up starts at once when decodeLagMs is more than ${AUDIO_RECEIVE_CATCH_UP_JUMP_MS} ms above the floor (the A/V sync cannot compensate that much); otherwise it starts after decodeLagMs stays above limitMs for ${AUDIO_RECEIVE_CATCH_UP_CONFIRM_MS} ms. Both paths require ${AUDIO_RECEIVE_CATCH_UP_COOLDOWN_MS} ms since the last start, so a receiver that fell behind once (objects delivered in a burst) is left to recover by itself.`,
    "The sounds are not counted as missed (see Missed): the sounds the decoder threw away were never output, so the playout never saw them. Compare this counter with playoutDrops and missedFrames.",
    "The gap left by the skipped sounds is concealed from the end of the previous sound, up to the concealment limit (100 ms); a longer gap stays silent.",
  ],
};

/** subscriber の Audio Playback の Missed */
export const AUDIO_PLAYOUT_MISSED_HELP: SectionHelp = {
  summary: `Sounds that should have been played but were not, with their total length. Cumulative since subscribing started. The counts and the ms add up to the total.`,
  items: [
    ...AUDIO_MISS_REASONS.map((reason) => ({
      term: reason,
      description: AUDIO_MISS_REASON_DESCRIPTIONS[reason],
    })),
    {
      term: "recentMisses",
      description: `Last ${MAX_RECENT_AUDIO_MISSES} missed sounds, newest first: time (UTC), reason, length and the slack at that time.`,
    },
  ],
  notes: [
    "While playback is off (playbackEnabled false) no sound is expected, so nothing is counted.",
    "A late sound can still play, but an older sound that no longer fits a gap is counted as staleMedia.",
    "playoutDrops counts backlog and staleMedia. The Worklet reports any rejected repair separately, under repairRejectedFrames and repairRejectedMs.",
  ],
};

// 止まりの原因ごとの説明 (stallAnalysis.ts の判定)
const STALL_CAUSE_DESCRIPTIONS: Record<StallCause, string> = {
  source:
    "The publisher did not capture frames. The TIMESTAMP jumps while the Object positions are consecutive.",
  loss: "Objects between the two frames had not arrived when they were needed.",
  discarded: "The next frame was received but discarded without being decoded.",
  arrival: "The next frame arrived too late to be decoded in time (network path or relay).",
  groupSwitchHold: "The next frame was held too long by the group switch hold.",
  decode: "The decoder output the next frame after its display time.",
  playout:
    "The frame was ready, but the jitter buffer's display time was late (the playout delay increased).",
  render: "The frame was ready at its display time, but rendering was late.",
  unknown:
    "Not enough records to decide (older than the window), or the frame took an unexpected path.",
};

/** subscriber の Stall Causes */
export const STALL_CAUSES_HELP: SectionHelp = {
  summary: `A stall is a display interval longer than ${DISPLAY_STALL_FACTOR}x the frame interval. Each stall is attributed to one cause, based on what happened to the frame that should have been rendered next. Count and total time since subscribing started.`,
  items: [
    ...STALL_CAUSES.map((cause) => ({
      term: cause,
      description: STALL_CAUSE_DESCRIPTIONS[cause],
    })),
    {
      term: "recentStalls",
      description: `Last ${MAX_RECENT_STALLS} stalls, newest first: time (UTC), cause, duration, Group / Object of the frame rendered after the stall, and TIMESTAMP step.`,
    },
  ],
};

/** subscriber の Loss */
export const LOSS_HELP: SectionHelp = {
  summary: "Objects and streams that did not arrive. Cumulative since subscribing started.",
  items: [
    { term: "missingObjects", description: "Objects skipped within a Group (Object ID gap)." },
    { term: "missingGroups", description: "Groups skipped (Group ID gap)." },
    { term: "subgroupStreamResets", description: "Subgroup streams ended by RESET_STREAM." },
    {
      term: "groupSwitchHoldExpirations",
      description:
        "Group switch holds released by the time limit, before the previous Group's stream ended.",
    },
    {
      term: "subgroupStreamResetsByCode",
      description:
        "subgroupStreamResets per RESET_STREAM error code (draft-ietf-moq-transport-23 Section 12.5).",
    },
    {
      term: "recentLossEvents",
      description: `Last ${MAX_RECENT_LOSS_EVENTS} stream resets and loss stalls, newest first (UTC). Kept apart from recentStalls, so arrival stalls do not push them out.`,
    },
  ],
};
