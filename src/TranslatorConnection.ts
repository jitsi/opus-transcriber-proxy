/*
 * Copyright @ 2025 - present 8x8, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { RtpTimestamper, RTP_CLOCK_RATE, FRAME_DURATION_MS } from './RtpTimestamper';
import { MediaPacer } from './MediaPacer';
import { bytesToBase64, base64ToBytes } from './translate/base64';
import { unrefTimer } from './translate/timers';
import { DEFAULT_PACE_LEAD_MS, PACE_HOLD_MS, PACE_PASS_THROUGH_MS } from './translate/env';
import { ChunkOrder } from './translate/chunkOrder';
import { wireInteger } from './translate/wireInteger';
import { markVoiceRefused, refusedVoiceOf } from './translate/voices';
import type { IOpusDecoder } from './OpusDecoder/opusTypes';
import type { IOpusEncoder } from './OpusEncoder/opusEncoderTypes';
import type { IWebSocket, MetricBatcher, TranslationRuntime } from './translate/runtime';
import { boundErrorText, describeErrorFrame, describeParseFailure } from './errorFrame';
import {
	defaultTranslationProvider,
	getTranslationProvider,
	normalizeTargetLanguage,
	type TranslationProviderEvent,
	type TranslationProviderId,
	type TranslationProviderSpec,
} from './translate/provider';

// The provider endpoints, protocol differences and session configuration live in ./translate/provider.ts.
export { normalizeTargetLanguage };

// Caps on audio buffered before the decoder/provider socket are ready. These bound per-connection
// memory if init stalls; with N (source, language) pairs the worst case is N times these values.
// 10 s of 24 kHz 16-bit mono PCM (~480 KB) before the provider session is ready — connect is normally
// sub-second, so hitting this means the socket is stuck and the buffered audio is stale anyway.
const MAX_PENDING_PCM_BYTES = 24000 * 2 * 10;
// The most translated audio the pacer may hold, in frames (15 s). Translated speech can run longer than
// the speech it translates, so a continuous speaker builds up lag; past this the oldest queued audio is
// dropped (what is heard stays near the source, at the cost of a skip) rather than the lag and the queue
// growing for the life of the direction. Before the pacer the client's jitter buffer did this dropping,
// invisibly. Dropped in blocks of OVERFLOW_DROP_FRAMES (3 s): one clean skip per block, where dropping a
// frame per push would punch a 20 ms hole into the audio about to play for every frame of a burst.
const MAX_PACED_FRAMES = (15 * 1000) / FRAME_DURATION_MS;
const OVERFLOW_DROP_FRAMES = (3 * 1000) / FRAME_DURATION_MS;
// The most queued audio released in one burst when a direction closes (3 s). A WebRTC client's jitter
// buffer holds about 4 s and flushes past that, so a longer burst would be partly discarded by the client
// anyway; the proxy drops the tail itself and says so.
const FLUSH_AT_CLOSE_MAX_FRAMES = (3 * 1000) / FRAME_DURATION_MS;
// A provider with a `session` or `setup` handshake (xAI, Gemini) must report the session ready
// (`session.updated`, `setupComplete`) within this long of the socket opening, or the direction is
// failed: audio buffers behind the handshake, so a session that never becomes ready would otherwise
// hold the direction open, silent.
const HANDSHAKE_TIMEOUT_MS = 10_000;
// The idle close is checked at least this often (see the idle timer in the constructor).
const IDLE_CHECK_MAX_INTERVAL_MS = 5_000;
// Provider close codes that are not worth a warning when no failure preceded them.
const EXPECTED_CLOSE_CODES: ReadonlySet<number> = new Set([1000, 1001, 1005]);
// After a `goAway` (Gemini, before its 60-minute session cap) the connection closes at the next pause:
// no translated speech playing and no source speech for GO_AWAY_QUIET_MS. Gemini's first translated audio
// comes about 2 s after the speech, so the quiet period is well above that lag: when it has passed with no
// translated speech playing, the translation of the last source speech has started and finished, or the
// session had nothing to say for it. At the latest it closes GO_AWAY_MARGIN_MS before the time the server
// named, so the close is the proxy's own and the proxy reopens the direction on the next frame; a speaker
// who never pauses for that long can lose the translation of the speech before that close. With no time
// named, the server's documented ~50 s applies.
const GO_AWAY_MARGIN_MS = 5_000;
const GO_AWAY_DEFAULT_TIME_LEFT_MS = 50_000;
const GO_AWAY_QUIET_MS = 5_000;
const GO_AWAY_CHECK_INTERVAL_MS = 250;
// ~10 s of 20 ms Opus frames queued while the WASM decoder initialises.
const MAX_PENDING_OPUS_FRAMES = 500;
// RTP ticks per emitted Opus frame (48000 Hz * 20 ms = 960). The talk-stop timestamp is one past the end of the run:
// the last frame's timestamp plus this, i.e. the timestamp the next contiguous packet would carry (were there no
// intervening silence before the next talk). Multiply before dividing so the arithmetic is an exact integer.
const SAMPLES_PER_FRAME = (RTP_CLOCK_RATE * FRAME_DURATION_MS) / 1000;

function safeToBase64(array: Uint8Array): string {
	return bytesToBase64(array);
}

function fromBase64(str: string): Uint8Array {
	return base64ToBytes(str);
}

/**
 * The text of a provider WebSocket message. OpenAI and xAI send text frames; Gemini sends its JSON in binary
 * frames, which arrive as an ArrayBuffer (the Worker, and Node, whose runtime sets `binaryType`). Anything
 * else goes to JSON.parse as its string form: null gives "null", which parses to null (ignored as a
 * non-object message), and anything else ("[object Blob]") fails and is logged as a parse failure with the
 * type of the frame.
 */
function frameText(data: unknown): string {
	if (typeof data === 'string') return data;
	if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
	if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
	return String(data);
}

// Threshold for "this PCM chunk contains speech, not silence". Int16 PCM
// samples are in [-32768, 32767]; speech RMS is typically >500, room silence
// is <50. We use 250 as a conservative gate that ignores low-level background
// noise but accepts even quiet speech.
const SPEECH_RMS_THRESHOLD = 250;

function pcmContainsSpeech(pcmBytes: Uint8Array): boolean {
	const sampleCount = pcmBytes.byteLength >> 1;
	if (sampleCount === 0) return false;
	const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength);
	let sumSquares = 0;
	for (let i = 0; i < sampleCount; i++) {
		const s = view.getInt16(i << 1, true);
		sumSquares += s * s;
	}
	const rms = Math.sqrt(sumSquares / sampleCount);
	return rms > SPEECH_RMS_THRESHOLD;
}

/**
 * Why a connection closed, reported on `onClosed`: `local` (the owner called close()), `remote` (the
 * provider closed an established socket without a preceding error), `rejected` (the provider closed the
 * socket within `REJECTED_MAX_SESSION_AGE_MS` of creation: during the handshake, right after it, or after
 * only a short run of audio; an accepted-then-dropped session, which repeated per frame or per round
 * trip would be a paid session start each time), `idle` (no media for the idle-close period),
 * `error` (a failure; `onError` fired first). The owner paces a reopen after `error` and `rejected`.
 */
export type TranslatorCloseReason = 'local' | 'remote' | 'rejected' | 'idle' | 'error';

/**
 * Audio (2 s at 24 kHz) after which the session counts as usable for the owner's reopen pacing
 * (`onSessionUsable`), once it has also sent translated speech back (a voice frame, not DTX silence): past
 * it a later failure starts from the base wait again. Audio sent alone is not enough: a session can take
 * audio and answer nothing (Gemini accepts a setup with a target language it does not support, and closes
 * the session with 1007 only afterwards).
 */
const SESSION_USABLE_AUDIO_SAMPLES = 24000 * 2;

// Input stall fill. A muted participant's frames simply stop, and OpenAI and xAI work on the audio they are
// given, not on wall-clock time: with nothing appended they never hear the pause that ends the phrase, so the
// translation of the last words stays inside the provider until the speaker unmutes and is heard then, ahead
// of the new speech. Measured on OpenAI and xAI (not on Gemini) with a 12 s stall mid-speech: the held phrase came out only
// after frames resumed, and within about a second of the stall once silence followed it (figures in
// docs/claude/translate.md). So when no frame has arrived for INPUT_STALL_MS the connection appends the
// silence that real time has put there, in step with the clock, up to INPUT_STALL_FILL_MAX_MS per stall (xAI
// endpoints a phrase at about 400 ms of silence; 1 s flushed both). A shorter stall gets no more
// silence than it lasted, and one under INPUT_STALL_MS none.
//
// Frames stop for more than a mute. The bridge discards digital silence (audio level 127) after the first few
// such packets and renumbers the stream past them, so a muted sender, a sender in DTX whose frames carry that
// level, and a source the bridge's loudest-speaker filter rejects all simply go quiet here. Each such stop
// longer than INPUT_STALL_MS is filled, and the provider takes the silence as input audio.
//
// INPUT_STALL_MS is half a second because frames that are held up and then arrive (a network stall, a blocked
// event loop) come after whatever silence was appended meanwhile, which puts a pause that never existed into
// the middle of a word: the threshold has to be above the delays that happen. It is also above the 400 ms at
// which a sender in Opus DTX sends a frame while silent, so if such frames do reach the proxy they keep the
// stall from starting. Whether they do has not been observed (DTX is off by default in jitsi-meet); if the
// bridge drops them, a DTX speaker's every pause over the threshold is one fill, like a mute.
const INPUT_STALL_MS = 500;
const INPUT_STALL_FILL_INTERVAL_MS = 100;
const INPUT_STALL_FILL_MAX_MS = 1000;
const INPUT_SAMPLES_PER_MS = 24;

/**
 * A provider close on a connection younger than this is `rejected`, not `remote`, and so is paced by
 * the owner. It covers a close mid-handshake, right after it, and after a short run of audio: a
 * provider that accepts the handshake and then drops every session a few seconds in would otherwise
 * be re-dialled once per round trip, each a billed session start on xAI. A healthy provider's own
 * closes (xAI's ~5 min idle drop and ~2 h cap) come long after it, and a direction that stayed open
 * for minutes with no audio (a muted participant with the idle close disabled) and was then dropped
 * by the provider's idle timeout is `remote` and reopens at once.
 */
const REJECTED_MAX_SESSION_AGE_MS = 30_000;

export interface TranslatorConnectionOptions {
	/** Target language code the provider accepts (e.g. "en", "es"; see provider.ts). */
	targetLanguage: string;
	/** Speech-to-speech provider; undefined → the runtime's default (`openai`). */
	provider?: TranslationProviderId;
	/**
	 * TTS voice for this direction, on a provider whose session takes one (xAI); undefined → the
	 * configured voice. The proxy derives it from the source id (`voiceForSource`) so a speaker
	 * keeps one voice across directions and connections.
	 */
	voice?: string;
	/**
	 * Called periodically with the audio duration translated since the previous
	 * report, plus a final delta on close; the deltas sum to this direction's total.
	 * Reporting incrementally (rather than once at close) means an abrupt kill —
	 * e.g. a Cloudflare Worker hitting its CPU limit — only loses the last partial
	 * interval, not the whole direction. Billing is linear in duration and the usage
	 * endpoint sums each report's `duration_seconds`, so periodic deltas are
	 * billing-equivalent to one cumulative report. Reporting-agnostic — the proxy
	 * wires this to the usage reporter. `durationSeconds` is derived from the participant's
	 * audio appended to the provider (24 kHz PCM).
	 */
	onUsageReport?: (durationSeconds: number, targetLanguage: string) => void;
}

/** A voice frame on its way to the bridge: what `sendAudioFrame` needs of an `EncodedFrame`. */
interface VoiceFrame {
	data: Uint8Array;
	audioLevel: number;
	/** No silence in the provider's audio between the previous voice frame and this one. */
	continuesSpeech: boolean;
}

export class TranslatorConnection {
	private static connectionCounter = 0;
	private connectionId: string;

	private localTag!: string;
	public get tag() {
		return this.localTag;
	}

	private connectionStatus: 'pending' | 'connected' | 'failed' | 'closed' = 'pending';
	private decoderStatus: 'pending' | 'ready' | 'failed' | 'closed' = 'pending';
	private encoderStatus: 'pending' | 'ready' | 'failed' | 'closed' = 'pending';
	// Guards doClose so teardown + onClosed run exactly once (a WS error is always followed by a close event).
	private isClosed = false;
	private opusDecoder?: IOpusDecoder<24000>;
	private opusEncoder?: IOpusEncoder;
	private providerWebSocket?: IWebSocket;
	// Fails the direction if a `session` or `setup` handshake does not complete (see HANDSHAKE_TIMEOUT_MS).
	private handshakeTimer?: ReturnType<typeof setTimeout>;
	// After a `goAway`: close at the next pause (closeIfPaused, checked every GO_AWAY_CHECK_INTERVAL_MS and at
	// the end of each talk), or when goAwayTimer fires. lastSourceSpeechAt is tracked only after the goAway.
	private closeAtNextPause = false;
	private goAwayTimer?: ReturnType<typeof setTimeout>;
	private goAwayCheckTimer?: ReturnType<typeof setInterval>;
	private lastSourceSpeechAt = 0;
	// The provider has sent translated speech (a voice frame): one condition of onSessionUsable.
	private receivedTranslatedAudio = false;
	// Idle close (see TranslationRuntimeConfig.idleCloseMs): the period, the periodic check, and when
	// media last arrived (creation time until the first frame, so a direction that never gets audio
	// is closed too).
	private readonly idleCloseMs: number;
	private idleTimer?: ReturnType<typeof setInterval>;
	private idleSince = Date.now();
	private readonly createdAt = Date.now();
	private sessionUsableReported = false;
	private pendingOpusFrames: Uint8Array[] = [];
	private pendingFramesOverflowed = false;
	private pendingAudioData: Uint8Array = new Uint8Array(0);

	private _lastMediaTime: number = -1;
	public get lastMediaTime() {
		return this._lastMediaTime;
	}

	/** The order of the source's packets by `chunk`; it also recognises a numbering that started again. */
	private chunkOrder = new ChunkOrder();
	// Input stall fill (see INPUT_STALL_MS): the pending check, when the last frame that was taken arrived,
	// the time up to which the provider's input is accounted for (the end of that frame's audio, or of the
	// silence appended since), and the silence appended in the current stall. The timer is armed by a frame
	// only when none is pending, so the hot path sets no timer per frame.
	private stallTimer?: ReturnType<typeof setTimeout>;
	private lastFrameTakenAt = 0;
	private inputCoveredUntil = 0;
	private stallFilledMs = 0;
	private lastTimestamp: number = -1;
	private warnedChunkRestart = false;
	private lastOpusFrameSize: number = -1;

	private totalSamplesSent: number = 0;
	private lastLoggedSecond: number = 0;
	// The participant's samples actually appended to the provider — the billable translated audio; the
	// silence of the input stall fill is appended too and is not counted. Distinct from
	// totalSamplesSent (which counts all decoded audio, including frames dropped before the socket
	// opens); usage is billed from this so a stalled/never-connected session that drops its buffered
	// audio isn't charged. See reportUsageDelta / sendAudioToProvider.
	private sentSamples = 0;
	// Samples already reported via onUsageReport. Each report fires the delta (sentSamples - reported)
	// so periodic reports sum to the direction's translated total; see reportUsageDelta.
	private reportedSamples = 0;
	private usageReportTimer?: ReturnType<typeof setInterval>;

	private readonly rtpTimestamper: RtpTimestamper;
	// Releases the encoded voice frames to the bridge at real time plus a lead instead of as the provider
	// delivers them. A provider may stream far faster than real time (Gemini streams at about real time) — xAI hands over each translated phrase, up to
	// several seconds of audio, in one burst of a few hundred milliseconds — and a burst longer than a WebRTC
	// client's jitter buffer (NetEQ: 200 packets, 4 s, by default) makes the client flush and lose part of the
	// phrase, while the transcript arrives complete. Undefined when pacing is disabled (`paceLeadMs` 0).
	//
	// With no lead configured the pacer goes by what the stream does, not by which provider it is. It starts
	// with a lead of PACE_PASS_THROUGH_MS, under which audio delivered at about real time (OpenAI: 400 ms chunks)
	// is never held: the listener's jitter buffer then sees the chunks as they come and adapts to them, which
	// hides a chunk that is a little late, where the same audio smoothed to a short lead is heard with breaks.
	// When the stream runs over PACE_PASS_THROUGH_MS ahead of real time it is one that bursts, and the lead
	// drops to DEFAULT_PACE_LEAD_MS until the stream has kept within PACE_PASS_THROUGH_MS for PACE_HOLD_MS:
	// a provider that bursts every phrase stays paced, and a real-time stream that once delivered a backlog
	// at once (after a stall on either side) goes back to passing through.
	private readonly pacer?: MediaPacer<VoiceFrame>;
	/** No lead was configured, so the pacer's lead follows the stream (see above). */
	private adaptivePacing = false;
	/** While the lead follows the stream: the time until which the stream is paced; 0 while it passes through. */
	private pacedUntil = 0;
	/** How often the stream went from passing through to paced, when it last did, and the time spent paced before that. */
	private pacedEntries = 0;
	private pacedSince = 0;
	private pacedMsTotal = 0;
	/** The pacer dropped queued frames since its last release: the next one released does not continue the last. */
	private pacerDroppedSinceRelease = false;
	// Whether the previous voice frame's speech was broken off since it came: the provider's audio held
	// silence (a dropped DTX frame), a delta failed to encode, the talk ended, or no voice frame has come yet.
	// A voice frame with this unset continues the previous one's speech. Where the provider sends its pauses
	// as silence (OpenAI) that is exact. Where it sends nothing between phrases (xAI) a pause shorter than the
	// talk timeout is taken for lateness too: it is still heard, as a wait for the late audio and not as
	// marked silence. (A drop at the pacer's cap is tracked separately, pacerDroppedSinceRelease.)
	private silenceSinceVoice = true;
	/** Frames stamped as late and not as a pause (`RtpFrameTiming.lateMs`), and their total lateness; logged at close. */
	private lateFrames = 0;
	private lateFramesMs = 0;
	private warnedPacerOverflow = false;
	/** Frames the pacer dropped at its cap over the direction's life; reported at close. */
	private pacerFramesDropped = 0;
	/** Releases whose send threw; the first is logged, the total at close. */
	private pacedSendFailures = 0;

	onError?: (tag: string, error: any) => void = undefined;
	onClosed?: (tag: string, reason: TranslatorCloseReason) => void = undefined;
	/**
	 * Fired once, when the session has taken `SESSION_USABLE_AUDIO_SAMPLES` of audio and has sent translated
	 * speech back, and so is evidently working. The owner clears the direction's reopen backoff on it, so an isolated failure hours later
	 * starts from the base wait again instead of a doubled one.
	 */
	onSessionUsable?: (tag: string) => void = undefined;
	onTranscription?: (transcript: string, targetLanguage: string, isInterim: boolean) => void = undefined;
	/**
	 * A translated Opus frame to forward. `audioLevel` is the frame's RFC 6464 level (0 = full scale .. 127 = silence)
	 * and `vad` its voice-activity flag, for the bridge to write into the ssrc-audio-level header extension. Only
	 * non-DTX frames are forwarded, so `vad` is true on every frame emitted: libopus's own VAD judged it voice.
	 */
	onAudioFrame?: (tag: string, chunk: number, timestamp: number, payload: string, audioLevel: number, vad: boolean) => void =
		undefined;
	// Talk boundaries: a "talk" is one contiguous run of translated audio. onTalkStart fires on the first frame of
	// the run (timestamp = that frame's RTP timestamp); onTalkStop fires when the output goes silent (see
	// armTalkSilenceTimer) with a timestamp one past the end of the run (the last frame's RTP timestamp + one frame),
	// i.e. the timestamp the next contiguous packet would carry — so the run spans [start, stop). onTalkStop also
	// reports the run's mediaInfo: bytesSent (total encoded Opus payload bytes) and duration (ms, the [start, stop)
	// span). The /v1/realtime/translations endpoint has no per-utterance boundary event, so end-of-talk is inferred
	// from an output-audio silence gap rather than an OpenAI "done" event.
	onTalkStart?: (tag: string, timestamp: number) => void = undefined;
	onTalkStop?: (tag: string, timestamp: number, mediaInfo: { bytesSent: number; duration: number }) => void = undefined;

	// Whether a talk is currently in progress (between onTalkStart and onTalkStop), the RTP timestamp of the most
	// recently emitted frame (to place the talk-stop boundary), the RTP timestamp of the run's first frame, and the
	// total encoded Opus bytes emitted in the run (for the stop's mediaInfo). See sendAudioFrame / endTalk.
	private talkActive = false;
	private lastFrameTimestamp = 0;
	private talkStartTimestamp = 0;
	private talkBytes = 0;
	// Accumulated transcript for the current run. Every provider streams transcript deltas (transcriptDelta events)
	// that are INCREMENTAL FRAGMENTS (append-only, e.g. " sin", "color", "periód", "ica") — NOT a cumulative
	// hypothesis. OpenAI sends no transcript-done event, so the fragments are concatenated here and the whole run
	// is emitted as the final at the talk-stop boundary (finalizePendingTranscript), then reset. xAI sends a
	// per-segment `session.output_transcript.updated` final (provider.serverTranscriptFinals), which is emitted
	// as the final at once and resets the buffer. Gemini behaves as OpenAI. Empty when nothing is pending.
	// See handleProviderEvent.
	private transcriptBuffer = '';
	// Debounce timer that ends the talk once BOTH output audio and (when enabled) the transcript have gone quiet
	// for talkSilenceTimeoutMs; re-armed on each audio frame and each transcript delta. talkDeadline is its absolute
	// wall-clock target, used to avoid a zero-playout transcript delta shortening a timer set from buffered audio.
	private talkTimeout?: ReturnType<typeof setTimeout>;
	private talkDeadline = 0;
	// End-of-talk silence timeout in ms; 0 disables inference (only a done event / close ends a talk). Set in the ctor.
	private readonly talkSilenceTimeoutMs: number;

	// Per-response latency measurement.
	// firstInputToFirstOutput (TTFA — "time to first audio") = wall-clock from
	//   the FIRST speech chunk we forwarded to OpenAI to the first translated
	//   audio frame returned. The headline number — how long the listener waits
	//   after the speaker starts before hearing translation begin.
	//
	// lastInputToFirstOutput = wall-clock from the MOST RECENT speech chunk we
	//   forwarded to the first translated audio frame. For a simultaneous
	//   translator this approaches ~0 because both streams are concurrent.
	//   Useful as "ongoing interpreter lag" if you sample it mid-response.
	//
	// firstInputAt / lastInputAppendAt update only on PCM chunks with RMS
	// above SPEECH_RMS_THRESHOLD — silence-padding chunks are ignored.
	// The translations endpoint has no per-response boundary event, so this
	// window is measured once per connection (TTFA of the first output).
	private firstInputAt: number | null = null;
	private lastInputAppendAt: number | null = null;
	private firstOutputAt: number | null = null;
	private responseIndex: number = 0;
	// Latency instrumentation (incl. the per-frame speech-RMS gate) is debug-only — it is a diagnostic,
	// not a production metric, so it adds no per-frame work on the hot path unless DEBUG is enabled.
	private readonly measureLatency: boolean;

	private options: TranslatorConnectionOptions;
	private readonly runtime: TranslationRuntime;
	private readonly provider: TranslationProviderSpec;
	private metricBatcher: MetricBatcher;

	constructor(tag: string, options: TranslatorConnectionOptions, runtime: TranslationRuntime) {
		this.connectionId = `translator-conn-${++TranslatorConnection.connectionCounter}`;
		this.localTag = tag;
		this.options = options;
		this.runtime = runtime;
		this.provider = getTranslationProvider(options.provider ?? defaultTranslationProvider(runtime.config), runtime.config);
		this.measureLatency = runtime.config.debug;
		this.talkSilenceTimeoutMs = runtime.config.talkSilenceTimeoutMs ?? 350;
		const paceLeadMs = runtime.config.paceLeadMs ?? PACE_PASS_THROUGH_MS;
		this.adaptivePacing = runtime.config.paceLeadMs === undefined;
		// The timestamper keeps its default gap threshold with the pacer in front: frames reach it up to a lead
		// ahead of their playout (a full lead while the pacer has a backlog, only the unplayed part of the
		// current chunk for a stream passed through), so an event-loop stall registers only as idle time beyond
		// that, and within a talk the late-speech rule covers up to its tolerance more.
		this.rtpTimestamper = new RtpTimestamper();
		if (paceLeadMs > 0) {
			this.pacer = new MediaPacer<VoiceFrame>({
				leadMs: paceLeadMs,
				frameDurationMs: FRAME_DURATION_MS,
				maxQueuedFrames: MAX_PACED_FRAMES,
				overflowDropFrames: OVERFLOW_DROP_FRAMES,
				onFrame: (frame) => {
					const continuesSpeech = frame.continuesSpeech && !this.pacerDroppedSinceRelease;
					this.pacerDroppedSinceRelease = false;
					this.sendAudioFrame(frame.data, frame.audioLevel, continuesSpeech);
				},
			});
			// One line for the first failure and a total at close: a deterministic throw would otherwise log
			// once per released frame, 50 a second per direction, and 150 in a row at a close-time flush.
			this.pacer.onError = (error) => {
				this.pacedSendFailures++;
				if (this.pacedSendFailures === 1) {
					this.logError('Failed to send a paced frame (further failures are counted and reported at close):', error);
				}
			};
			this.pacer.onOverflow = (dropped) => {
				this.pacerDroppedSinceRelease = true;
				this.pacerFramesDropped += dropped;
				this.metricBatcher.increment({ name: 'translation_paced_frames_dropped', worker: 'opus-transcriber-proxy', errorType: 'overflow', count: dropped });
				if (!this.warnedPacerOverflow) {
					this.warnedPacerOverflow = true;
					this.runtime.logger.warn(
						`[${this.connectionId}] [${this.options.targetLanguage}] translated audio for tag ${this.localTag} is more than ` +
							`${(MAX_PACED_FRAMES * FRAME_DURATION_MS) / 1000} s behind real time; dropping the oldest ` +
							`${(dropped * FRAME_DURATION_MS) / 1000} s (warning once; the total is reported at close)`,
					);
				}
			};
		}
		this.idleCloseMs = runtime.config.idleCloseMs ?? this.provider.defaultIdleCloseMs;
		this.metricBatcher = runtime.createMetricBatcher();

		if (this.idleCloseMs > 0) {
			// Check a few times per period rather than re-arming a timer on every 20 ms frame, and at least every
			// IDLE_CHECK_MAX_INTERVAL_MS, so the close comes at most that long after idleCloseMs (Gemini's default
			// must come before the server's 120 s).
			this.idleTimer = setInterval(
				() => this.checkIdle(),
				Math.min(IDLE_CHECK_MAX_INTERVAL_MS, Math.max(1000, Math.floor(this.idleCloseMs / 4))),
			);
			unrefTimer(this.idleTimer);
		}

		// Report usage incrementally (periodic deltas) while the direction is open, but only when a
		// reporter is wired AND an interval is configured — dev/replay sessions pass no onUsageReport
		// and thus start no timer. The final remaining delta is flushed in doClose().
		const iv = this.runtime.config.usageReportIntervalMs;
		if (this.options.onUsageReport && iv && iv > 0) {
			this.usageReportTimer = setInterval(() => this.reportUsageDelta(), iv);
			unrefTimer(this.usageReportTimer);
		}

		this.initializeOpusDecoder();
		this.initializeOpusEncoder();
		// Deferred to a microtask so the proxy has wired onError/onClosed by the time it runs — otherwise a
		// synchronous failure in `new WebSocket` (e.g. a bad URL) would have no callback to report through.
		queueMicrotask(() => this.initializeProviderWebSocket());
	}

	private log(message: string): void {
		this.runtime.logger.debug(`[${this.connectionId}] ${message}`);
	}

	private logWarn(message: string): void {
		this.runtime.logger.warn(`[${this.connectionId}] ${message}`);
	}

	private logError(message: string, error?: any): void {
		if (error !== undefined) {
			this.runtime.logger.error(`[${this.connectionId}] ${message}`, error);
		} else {
			this.runtime.logger.error(`[${this.connectionId}] ${message}`);
		}
	}

	private async initializeOpusDecoder(): Promise<void> {
		try {
			this.log(`Creating Opus decoder for tag: ${this.localTag}`);
			this.opusDecoder = this.runtime.createOpusDecoder({
				sampleRate: 24000,
				channels: 1,
			});

			await this.opusDecoder.ready;
			this.decoderStatus = 'ready';
			this.log(`Opus decoder ready for tag: ${this.localTag}`);
			this.processPendingOpusFrames();
		} catch (error) {
			this.logError(`Failed to create Opus decoder for tag ${this.localTag}:`, error);
			this.decoderStatus = 'failed';
			// Notify before doClose() detaches the callbacks.
			this.onError?.(this.localTag, `Error initializing Opus decoder: ${error instanceof Error ? error.message : String(error)}`);
			this.doClose(true, 'error');
		}
	}

	private async initializeOpusEncoder(): Promise<void> {
		try {
			this.log(`Creating Opus encoder for tag: ${this.localTag}`);
			this.opusEncoder = this.runtime.createOpusEncoder({
				sampleRate: 24000,
				channels: 1,
				application: 'voip',
				bitrate: 64000,
				complexity: 5,
				// DTX lets libopus's VAD flag comfort-noise/silence frames (EncodedFrame.inDtx). We use that to
				// bracket talks by actual voice and to drop silence frames, since the translated audio stream is
				// otherwise continuous (OpenAI keeps emitting during input silence). See sendAudioFrame.
				// Also load-bearing for the ssrc-audio-level `vad` flag: sendAudioFrame reports vad=true on every frame
				// it forwards, which is only honest because the DTX (non-voice) frames are dropped before that point.
				dtx: true,
			});

			await this.opusEncoder.ready;
			this.encoderStatus = 'ready';
			this.log(`Opus encoder ready for tag: ${this.localTag}`);
		} catch (error) {
			this.logError(`Failed to create Opus encoder for tag ${this.localTag}:`, error);
			this.encoderStatus = 'failed';
			// Notify before doClose() detaches the callbacks. Without the encoder the return path can't produce
			// translated audio, so tear the connection down (matching the decoder path) instead of leaving it
			// open and silently dropping every translated frame.
			this.onError?.(this.localTag, `Error initializing Opus encoder: ${error instanceof Error ? error.message : String(error)}`);
			this.doClose(true, 'error');
		}
	}

	private initializeProviderWebSocket(): void {
		// The connection may have been torn down (doClose) before this deferred init runs.
		if (this.isClosed) {
			return;
		}
		const provider = this.provider;
		try {
			// A bearer token goes in the auth subprotocol (Node) or the Authorization header (Worker); a key that
			// is not a bearer token (Gemini) goes in its header in both. Only one form is sent (OpenAI rejects both).
			const ws = this.runtime.createOutboundWebSocket(
				provider.url,
				provider.auth.kind === 'header'
					? { protocols: [...provider.protocols], apiKey: { header: provider.auth.header, value: provider.apiKey } }
					: { protocols: [...provider.protocols], bearerToken: provider.apiKey, authSubprotocolPrefix: provider.auth.subprotocolPrefix },
			);

			this.log(`Opening ${provider.name} WebSocket for translation to ${this.options.targetLanguage}`);

			this.providerWebSocket = ws;

			ws.addEventListener('open', () => {
				this.log(`${provider.name} WebSocket connected for translation to ${this.options.targetLanguage}`);
				if (provider.handshake === 'open') {
					// OpenAI: configure and stream at once.
					ws.send(JSON.stringify(provider.buildConfigureMessage(this.options.targetLanguage, this.options.voice)));
					this.markConnected();
					return;
				}
				// Gemini: configure at once; audio may only follow `setupComplete`.
				if (provider.handshake === 'setup') {
					ws.send(JSON.stringify(provider.buildConfigureMessage(this.options.targetLanguage, this.options.voice)));
				}
				// xAI: the server opens with `session.created`; `session.update` is answered with
				// `session.updated`, and audio may only follow that (see handleProviderEvent).
				this.handshakeTimer = setTimeout(() => {
					if (this.isClosed || this.connectionStatus !== 'pending') return;
					this.logError(`${provider.name} session not ready ${HANDSHAKE_TIMEOUT_MS}ms after connect for tag ${this.localTag}`);
					this.runtime.writeMetric({
						name: `${provider.id}_api_error`,
						worker: 'opus-transcriber-proxy',
						errorType: 'handshake_timeout',
					});
					this.onError?.(this.localTag, `${provider.name} session handshake timed out`);
					this.doClose(true, 'error');
				}, HANDSHAKE_TIMEOUT_MS);
				unrefTimer(this.handshakeTimer);
			});

			ws.addEventListener('message', (event) => {
				this.handleProviderMessage(event.data);
			});

			ws.addEventListener('error', (event) => {
				const errorMessage = (event as { message?: string; }).message ?? 'WebSocket error';
				if (this.isClosed) {
					// Our own close() in flight: xAI does not answer the client's Close frame, so the socket ends
					// 1006 with an error event about a second later. Not a provider failure, so not an error line.
					this.log(`${provider.name} WebSocket error after close for tag ${this.localTag}: ${errorMessage}`);
					return;
				}
				this.logError(`${provider.name} WebSocket error for tag ${this.localTag}: ${errorMessage}`);
				this.runtime.writeMetric({
					name: `${provider.id}_api_error`,
					worker: 'opus-transcriber-proxy',
					errorType: 'websocket_error',
				});
				// Notify before doClose() detaches the callbacks. doClose() is idempotent, so the close event
				// that always follows an error is a no-op.
				this.onError?.(this.localTag, `Error connecting to ${provider.name} service: ${errorMessage}`);
				this.doClose(true, 'error');
			});

			ws.addEventListener('close', (event) => {
				this.log(
					`${provider.name} WebSocket closed for tag ${this.localTag}: code=${event.code} reason=${event.reason || 'none'} wasClean=${event.wasClean}`,
				);
				// A provider that reports a failure only in the close frame (Gemini: a refused setup is close 1007).
				const failure = this.isClosed ? undefined : provider.closeFailure(event.code, event.reason);
				if (failure !== undefined) {
					this.logError(`${failure} (tag ${this.localTag})`);
					this.runtime.writeMetric({
						name: `${provider.id}_api_error`,
						worker: 'opus-transcriber-proxy',
						errorType: `close_${event.code}`,
					});
					// Notify before doClose() detaches the callbacks.
					this.onError?.(this.localTag, failure);
					this.doClose(true, 'error');
					return;
				}
				// Gemini's inactivity close (1008): a provider drop like xAI's idle close, not a failure, but logged at
				// info so it can be seen (the idle close default is meant to come first).
				const inactivityClose = provider.inactivityClose(event.code, event.reason);
				if (!this.isClosed && inactivityClose) {
					this.runtime.logger.info(
						`[${this.connectionId}] ${provider.name} closed the session for tag ${this.localTag} for inactivity (close ${event.code}): ${boundErrorText(event.reason)}`,
					);
				}
				// A close code other than normal (1000), going away (1001) or none (1005), or the inactivity close: not
				// a failure the provider spec names, but worth seeing.
				if (!this.isClosed && !EXPECTED_CLOSE_CODES.has(event.code ?? 1005) && !inactivityClose) {
					this.logWarn(
						`${provider.name} closed the session for tag ${this.localTag} with code ${event.code}: ${boundErrorText(event.reason || 'no reason')}`,
					);
					this.runtime.writeMetric({
						name: `${provider.id}_api_error`,
						worker: 'opus-transcriber-proxy',
						errorType: `close_${event.code}`,
					});
				}
				// A session the provider closed within REJECTED_MAX_SESSION_AGE_MS of creation (mid-handshake, right
				// after it, or after a short run of audio) is reported as `rejected`, so the owner paces the re-dial
				// instead of opening a new (billable) session per frame or per round trip. One that lived longer was
				// healthy, however little audio it carried.
				const rejected = Date.now() - this.createdAt < REJECTED_MAX_SESSION_AGE_MS;
				this.doClose(true, rejected ? 'rejected' : 'remote');
			});
		} catch (error) {
			this.logError(`Failed to create ${provider.name} WebSocket for tag ${this.localTag}:`, error);
			this.runtime.writeMetric({
				name: `${provider.id}_api_error`,
				worker: 'opus-transcriber-proxy',
				errorType: 'connection_failed',
			});
			this.connectionStatus = 'failed';
			// Notify before doClose() detaches the callbacks, then tear down so the proxy removes this session.
			this.onError?.(this.localTag, `Failed to connect to ${provider.name} service: ${error instanceof Error ? error.message : String(error)}`);
			this.doClose(true, 'error');
		}
	}

	/** Fire onSessionUsable once the session has taken enough audio and has answered with audio. */
	private reportUsableOnce(): void {
		if (this.sessionUsableReported || !this.receivedTranslatedAudio || this.sentSamples < SESSION_USABLE_AUDIO_SAMPLES) return;
		this.sessionUsableReported = true;
		this.onSessionUsable?.(this.localTag);
	}

	/** The provider session is ready for audio: flush what buffered while it was pending. */
	private markConnected(): void {
		if (this.handshakeTimer !== undefined) {
			clearTimeout(this.handshakeTimer);
			this.handshakeTimer = undefined;
		}
		this.connectionStatus = 'connected';
		this.processPendingAudioData();
	}

	/** Close the direction if no media has arrived for idleCloseMs (see TranslationRuntimeConfig). */
	private checkIdle(): void {
		if (this.isClosed) return;
		// Not while translated audio is still playing out: translation lags the source by seconds, so a
		// speaker who finishes and mutes would otherwise have the tail of the last utterance cut off. With
		// the talk timer disabled a talk never ends, so it cannot be allowed to hold the direction open —
		// but audio still queued in the pacer always can: the queue is bounded (MAX_PACED_FRAMES) and drains
		// at real time, so once the provider stops producing the deferral lasts at most that long.
		if (this.talkActive && this.talkSilenceTimeoutMs > 0) return;
		if (this.pacer && this.pacer.queuedFrames > 0) return;
		const idleFor = Date.now() - this.idleSince;
		if (idleFor < this.idleCloseMs) return;
		this.runtime.logger.info(
			`[${this.connectionId}] Closing idle translation direction for tag ${this.localTag} (${this.options.targetLanguage}): no media for ${idleFor}ms`,
		);
		this.doClose(true, 'idle');
	}

	handleMediaEvent(mediaEvent: any): void {
		if (mediaEvent.media?.payload === undefined) {
			this.log(`No media payload in event for tag: ${this.localTag}`);
			return;
		}

		if (mediaEvent.media?.tag !== this.localTag) {
			this.log(`Received media for tag ${mediaEvent.media.tag} on connection for tag ${this.localTag}, ignoring.`);
			return;
		}

		this._lastMediaTime = Date.now();
		this.idleSince = this._lastMediaTime;

		let opusFrame: Uint8Array;

		try {
			opusFrame = fromBase64(mediaEvent.media.payload);
		} catch (error) {
			this.logError(`Failed to decode base64 media payload for tag ${this.localTag}:`, error);
			return;
		}

		this.metricBatcher.increment({
			name: 'audio_packet_received',
			worker: 'opus-transcriber-proxy',
		});

		const chunkNo = wireInteger(mediaEvent.media?.chunk);
		const timestamp = wireInteger(mediaEvent.media?.timestamp);
		if (chunkNo !== undefined && timestamp !== undefined) {
			const step = this.chunkOrder.next(chunkNo);
			if (step === 'old') {
				this.runtime.writeMetric({
					name: 'audio_packet_discarded',
					worker: 'opus-transcriber-proxy',
				});
				return;
			}

			if (step.restarted) {
				// The old and the new numbers do not compare, so there is no gap to conceal.
				if (!this.warnedChunkRestart) {
					this.warnedChunkRestart = true;
					this.runtime.logger.warn(`[${this.connectionId}] The chunk numbering started again for tag ${this.localTag} without a start event`);
				}
			} else if (step.lost > 0 && this.decoderStatus == 'ready') {
				const timestampDelta = timestamp - this.lastTimestamp;
				this.doConcealment(opusFrame, step.lost + 1, timestampDelta);
			}
			this.lastTimestamp = timestamp;
		}

		// The frame is taken (not a late or repeated packet, which must not pass for the source resuming): it
		// ends any stall and gives the next one its own budget.
		this.lastFrameTakenAt = this._lastMediaTime;
		this.inputCoveredUntil = this._lastMediaTime + FRAME_DURATION_MS;
		this.stallFilledMs = 0;
		if (this.stallTimer === undefined) {
			this.armStallTimer(INPUT_STALL_MS);
		}

		if (this.decoderStatus === 'ready' && this.opusDecoder) {
			this.processOpusFrame(opusFrame);
		} else if (this.decoderStatus === 'pending') {
			if (this.pendingOpusFrames.length >= MAX_PENDING_OPUS_FRAMES) {
				// Decoder init has not completed in ~10 s of audio — drop rather than grow without bound.
				if (!this.pendingFramesOverflowed) {
					this.pendingFramesOverflowed = true;
					this.runtime.logger.warn(`[${this.connectionId}] Dropping queued opus frames for tag ${this.localTag}: decoder still initialising after ${MAX_PENDING_OPUS_FRAMES} frames`);
				}
			} else {
				this.pendingOpusFrames.push(opusFrame);
			}
		} else {
			this.log(`Not queueing opus frame for tag: ${this.localTag}: decoder ${this.decoderStatus}`);
		}
	}

	private armStallTimer(delayMs: number): void {
		// Clamped: a step of the wall clock must neither park the check far in the future nor spin it.
		this.stallTimer = setTimeout(() => this.checkInputStall(), Math.min(INPUT_STALL_MS, Math.max(0, delayMs)));
		unrefTimer(this.stallTimer);
	}

	/**
	 * Append silence to the provider while the source sends nothing (see INPUT_STALL_MS), so the provider
	 * hears the pause and finishes the phrase it holds. The silence is not reported as usage and does not
	 * count toward the session being usable: it is not the participant's audio. (The provider still takes it
	 * as input audio.)
	 */
	private checkInputStall(): void {
		this.stallTimer = undefined;
		if (this.isClosed) return;
		const now = Date.now();
		const sinceFrame = now - this.lastFrameTakenAt;
		if (sinceFrame < INPUT_STALL_MS) {
			// Frames arrived since the timer was set (or the clock stepped back): look again once the newest
			// could have stalled.
			this.armStallTimer(INPUT_STALL_MS - sinceFrame);
			return;
		}
		// Not ahead of the participant's own audio: while the session is connecting that audio waits in the
		// PCM buffer, and while the decoder initialises in the frame queue. The timer stays, so a stall still
		// in progress when they have gone out is filled then, in one append; one that ended meanwhile is not.
		const ready = this.connectionStatus === 'connected' && this.providerWebSocket !== undefined
			&& this.decoderStatus !== 'pending' && this.pendingOpusFrames.length === 0;
		if (ready) {
			// Whole 20 ms frames only; the remainder stays uncovered and goes out with the next fill.
			const fillMs = Math.min(now - this.inputCoveredUntil, INPUT_STALL_FILL_MAX_MS - this.stallFilledMs);
			const frames = Math.floor(fillMs / FRAME_DURATION_MS);
			if (frames > 0) {
				const ms = frames * FRAME_DURATION_MS;
				if (this.stallFilledMs === 0) {
					this.log(`[${this.options.targetLanguage}] no media for ${sinceFrame} ms on tag ${this.localTag}: appending silence`);
				}
				if (!this.sendAudioToProvider(safeToBase64(new Uint8Array(ms * INPUT_SAMPLES_PER_MS * 2)), 0)) {
					// The send failed and said so. Give this stall up, so the failure is logged once and not at
					// every step; the next frame starts a new check.
					this.runtime.logger.warn(`[${this.connectionId}] Stopped appending silence for tag ${this.localTag}: the send failed`);
					return;
				}
				this.inputCoveredUntil += ms;
				this.stallFilledMs += ms;
			}
		}
		// Until the budget is spent; the next frame starts a new stall check.
		if (this.stallFilledMs < INPUT_STALL_FILL_MAX_MS) {
			this.armStallTimer(INPUT_STALL_FILL_INTERVAL_MS);
		}
	}

	/**
	 * Forget the last chunk and timestamp, so the next packet is taken as the first of its stream. Called
	 * on the source's `start` event, where the bridge's numbering starts again (docs/claude/protocol.md).
	 */
	resetChunkTracking(): void {
		this.chunkOrder.reset();
		this.lastTimestamp = -1;
	}

	private doConcealment(opusFrame: Uint8Array, chunkDelta: number, timestampDelta: number) {
		if (!this.opusDecoder) return;

		const lostFrames = chunkDelta - 1;
		if (lostFrames <= 0 || this.lastOpusFrameSize <= 0) return;

		const lostFramesInSamples = lostFrames * this.lastOpusFrameSize;
		const timestampDeltaInSamples = timestampDelta > 0 ? (timestampDelta / 48000) * 24000 : Infinity;
		const maxConcealment = 120 * 24; /* 120 ms at 24 kHz */

		const samplesToConceal = Math.min(lostFramesInSamples, timestampDeltaInSamples, maxConcealment);

		try {
			const concealedAudio = this.opusDecoder.conceal(opusFrame, samplesToConceal);
			if (concealedAudio.errors.length > 0) {
				this.runtime.writeMetric({
					name: 'audio_decode_failure',
					worker: 'opus-transcriber-proxy',
				});
			} else {
				this.sendOrEnqueueDecodedAudio(concealedAudio.audioData);
				this.runtime.writeMetric({
					name: 'audio_loss_concealment',
					worker: 'opus-transcriber-proxy',
				});
			}
		} catch (error) {
			this.logError(`Error concealing ${samplesToConceal} samples for tag ${this.localTag}:`, error);
		}
	}

	private processOpusFrame(opusFrame: Uint8Array): void {
		if (!this.opusDecoder) {
			this.logError(`No opus decoder available for tag: ${this.localTag}`);
			return;
		}

		try {
			const decodedAudio = this.opusDecoder.decodeFrame(opusFrame);
			if (decodedAudio.errors.length > 0) {
				this.logError(`Opus decoding errors for tag ${this.localTag}:`, decodedAudio.errors);
				this.runtime.writeMetric({
					name: 'audio_decode_failure',
					worker: 'opus-transcriber-proxy',
				});
				return;
			}
			this.metricBatcher.increment({
				name: 'audio_packet_decoded',
				worker: 'opus-transcriber-proxy',
			});
			this.lastOpusFrameSize = decodedAudio.samplesDecoded;
			this.sendOrEnqueueDecodedAudio(decodedAudio.audioData);
		} catch (error) {
			this.logError(`Error processing audio data for tag ${this.localTag}:`, error);
		}
	}

	private sendOrEnqueueDecodedAudio(audioData: Uint8Array) {
		const samplesSent = audioData.length / 2; // 16-bit samples
		this.totalSamplesSent += samplesSent;
		const currentSecond = Math.floor(this.totalSamplesSent / 24000);
		if (currentSecond > this.lastLoggedSecond) {
			this.log(`Sent ${currentSecond} second(s) of audio for tag: ${this.localTag}`);
			this.lastLoggedSecond = currentSecond;
		}

		// Latency measurement (debug-only): only update timestamps on speech chunks (RMS gate). Silence
		// padding doesn't count. The RMS scan runs only when latency instrumentation is enabled.
		if (this.measureLatency && pcmContainsSpeech(audioData)) {
			const now = Date.now();
			if (this.firstInputAt === null) {
				this.firstInputAt = now;
			}
			this.lastInputAppendAt = now;
		}
		// After a goAway the close waits for the source to be quiet (closeIfPaused). The scan runs only then.
		if (this.closeAtNextPause && pcmContainsSpeech(audioData)) {
			this.lastSourceSpeechAt = Date.now();
		}

		if (this.connectionStatus === 'connected' && this.providerWebSocket) {
			const encodedAudio = safeToBase64(audioData);
			this.sendAudioToProvider(encodedAudio, samplesSent);
		} else if (this.connectionStatus === 'pending') {
			if (this.pendingAudioData.length + audioData.length <= MAX_PENDING_PCM_BYTES) {
				const merged = new Uint8Array(this.pendingAudioData.length + audioData.length);
				merged.set(this.pendingAudioData);
				merged.set(audioData, this.pendingAudioData.length);
				this.pendingAudioData = merged;
			} else {
				// Connection still pending and the buffer is full — drop the accumulated audio rather than
				// send on a socket that has not opened yet (and keep memory bounded). processPendingAudioData
				// flushes the buffer once the connection opens.
				this.runtime.logger.warn(`[${this.connectionId}] Dropping buffered audio for tag ${this.localTag}: pending PCM buffer full (>${MAX_PENDING_PCM_BYTES} bytes) before connect`);
				this.pendingAudioData = new Uint8Array(audioData);
			}
		} else {
			this.log(`Not queueing audio data for tag: ${this.localTag}: connection ${this.connectionStatus}`);
		}
	}

	private processPendingOpusFrames(): void {
		if (this.pendingOpusFrames.length === 0) return;

		this.log(`Processing ${this.pendingOpusFrames.length} queued media payloads for tag: ${this.localTag}`);

		const queued = [...this.pendingOpusFrames];
		this.pendingOpusFrames = [];

		for (const frame of queued) {
			this.processOpusFrame(frame);
		}
	}

	/** Append base64 PCM to the provider; false when it could not be sent (logged here). */
	private sendAudioToProvider(encodedAudio: string, sampleCount: number): boolean {
		if (!this.providerWebSocket) {
			this.logError(`No websocket available for tag: ${this.localTag}`);
			return false;
		}

		try {
			this.providerWebSocket.send(JSON.stringify(this.provider.buildAudioMessage(encodedAudio)));
			// Count toward usage only the participant's audio actually appended (see reportUsageDelta); the
			// stall fill passes 0.
			this.sentSamples += sampleCount;
			this.reportUsableOnce();
			this.metricBatcher.increment({
				name: 'backend_audio_sent',
				worker: 'opus-transcriber-proxy',
			});
			return true;
		} catch (error) {
			this.logError(`Failed to send audio to ${this.provider.name} for tag ${this.localTag}`, error);
			return false;
		}
	}

	private processPendingAudioData(): void {
		if (this.pendingAudioData.length === 0) return;

		this.log(`Processing ${this.pendingAudioData.length} bytes of queued audio for tag: ${this.localTag}`);

		const flushedSamples = this.pendingAudioData.length / 2; // 16-bit samples
		const encodedAudio = safeToBase64(this.pendingAudioData);
		this.pendingAudioData = new Uint8Array(0);

		this.sendAudioToProvider(encodedAudio, flushedSamples);
	}

	private handleProviderMessage(data: unknown): void {
		// xAI does not answer our Close frame, so its socket's listeners outlive doClose by about a second; an
		// `error` event it sends in that window is not this direction's failure and must not count as one.
		if (this.isClosed) return;
		const provider = this.provider;
		let parsedMessage: unknown;
		try {
			parsedMessage = JSON.parse(frameText(data));
		} catch (parseError) {
			this.logError(`Failed to parse ${provider.name} message as JSON for tag ${this.localTag}: ${describeParseFailure(parseError, data)}`);
			return;
		}
		for (const event of provider.parseMessage(parsedMessage)) {
			// An event can close the direction (an error or a goAway); the rest of the message is then not this direction's.
			if (this.isClosed) return;
			this.handleProviderEvent(event);
		}
	}

	private handleProviderEvent(event: TranslationProviderEvent): void {
		const provider = this.provider;
		switch (event.kind) {
			// Session handshake: xAI's `session.created` asks for the configuration, its `session.updated` and
			// Gemini's `setupComplete` permit audio. OpenAI echoes a `session.updated` too, but it is connected on
			// open already, so this only acts while the connection is still pending.
			case 'configure':
				this.log(`[${this.options.targetLanguage}] ${provider.name} session created: ${event.detail ?? ''}`);
				if (provider.handshake === 'session' && this.providerWebSocket && this.connectionStatus === 'pending') {
					this.providerWebSocket.send(JSON.stringify(provider.buildConfigureMessage(this.options.targetLanguage, this.options.voice)));
				}
				return;
			case 'ready':
				this.log(`[${this.options.targetLanguage}] ${provider.name} session ready${event.detail ? `: ${event.detail}` : ''}`);
				if (this.connectionStatus === 'pending') {
					this.markConnected();
				}
				return;
			case 'audio':
				this.handleTranslatedAudio(event.pcm);
				return;
			case 'transcriptDelta':
				// Deltas are incremental fragments (append-only), not a cumulative hypothesis. Forward each as an
				// interim (server.ts gates on `sendBack`/`sendBackInterim`) and concatenate into the run buffer so the
				// whole utterance can be emitted as the final at the talk-stop boundary (OpenAI and Gemini send no
				// transcript-done event; see finalizePendingTranscript) or replaced by the provider's own final below.
				// Suppressed when transcripts disabled.
				if (this.runtime.config.emitTranscripts) {
					this.onTranscription?.(event.text, this.options.targetLanguage, /* isInterim */ true);
					this.transcriptBuffer += event.text;
					// Extend the talk so it doesn't end (finalizing the transcript / emitting the audio stop) while the
					// transcript is still streaming past the audio. playoutAhead is 0 — text has no playout. This also
					// arms the timer when no audio talk is active (a transcript before the first audio frame, or a late
					// fragment after a talk ended): the buffered transcript then finalizes on its own silence with no
					// audio stop — preferable to attaching a stray trailing fragment to the next utterance's final.
					this.armTalkSilenceTimer(0);
				}
				return;
			case 'transcriptFinal':
				// A per-segment transcript final (xAI). Its text is the segment's whole translation (measured equal to
				// the concatenated deltas), so emit it as the final now and drop the buffered fragments, instead of
				// waiting for the talk-stop silence. It lands ~1.5 s after the source phrase ends and typically before
				// the segment's audio, so the subtitle leads the translated speech. No provider sends a per-segment
				// AUDIO boundary, so the talk-stop stays silence-driven (armTalkSilenceTimer).
				if (this.runtime.config.emitTranscripts) {
					const text = event.text.trim();
					this.transcriptBuffer = '';
					if (text) {
						this.log(`[${this.options.targetLanguage}] transcript final (segment ${event.segment ?? '?'}): ${text}`);
						this.onTranscription?.(text, this.options.targetLanguage, /* isInterim */ false);
					}
				}
				return;
			case 'goAway':
				this.handleGoAway(event.timeLeftMs, event.timeLeftRaw);
				return;
			case 'error':
				this.handleProviderError(event.frame, event.message, event.errorType);
				return;
			case 'other':
				// No provider sends a per-utterance AUDIO boundary event (audio-done / response.done): output audio
				// streams as deltas, so the talk-stop is driven by the silence timer (armTalkSilenceTimer), and for
				// OpenAI and Gemini so is the transcript final (finalizePendingTranscript).
				this.log(`[${this.options.targetLanguage}] Received event: ${event.label}`);
				return;
			default:
				// A new event kind must be handled above: this fails the type check until it is.
				event satisfies never;
		}
	}

	/** Translated audio: base64-encoded PCM16 at 24 kHz, re-encoded to Opus and forwarded as RTP. */
	private handleTranslatedAudio(delta: string): void {
		// Latency: capture both TTFA and ongoing-lag on the first audio of this response window. For a
		// simultaneous translator the headline metric is TTFA.
		if (this.measureLatency && this.firstOutputAt === null) {
			this.firstOutputAt = Date.now();
			this.responseIndex++;
			const ttfa = this.firstInputAt !== null
				? this.firstOutputAt - this.firstInputAt
				: null;
			const lastInputToFirstOutput = this.lastInputAppendAt !== null
				? this.firstOutputAt - this.lastInputAppendAt
				: null;
			this.runtime.logger.info(
				`[${this.connectionId}] [${this.options.targetLanguage}] `
				+ `Translator latency response=${this.responseIndex} `
				+ `TTFA=${ttfa}ms lastInputToFirstOutput=${lastInputToFirstOutput}ms`,
			);
		}
		this.log(`[${this.options.targetLanguage}] Received audio delta, length: ${delta.length}`);

		if (this.encoderStatus !== 'ready' || !this.opusEncoder) return;
		try {
			const pcmBytes = fromBase64(delta);
			const opusFrames = this.opusEncoder.encodeFrame(pcmBytes);
			for (const frame of opusFrames) {
				// DTX frame: libopus's VAD marked this as comfort-noise/silence, not voice. Don't forward it to
				// the bridge, don't pace it and don't count it as talk activity. The silence timer (armed only
				// by the voice frames) then ends the talk after the configured silence, and the RtpTimestamper
				// inserts the real gap when voice resumes — so a live mic's continuous ambient/near-silent
				// output no longer holds the talk open forever, and no silence packets are sent downstream.
				if (frame.inDtx) {
					this.silenceSinceVoice = true;
					continue;
				}
				// A voice frame: the session has answered (OpenAI and Gemini stream silence too, which does not count).
				if (!this.receivedTranslatedAudio) {
					this.receivedTranslatedAudio = true;
					this.reportUsableOnce();
				}
				// Adjacent to the previous voice frame in the provider's audio: if it reaches the
				// timestamper late, that is late delivery and not a pause (see sendAudioFrame).
				const continuesSpeech = !this.silenceSinceVoice;
				this.silenceSinceVoice = false;
				if (this.pacer) {
					this.pacer.push({ data: frame.data, audioLevel: frame.audioLevel, continuesSpeech });
					if (this.adaptivePacing) {
						this.followStream(this.pacer);
					}
				} else {
					this.sendAudioFrame(frame.data, frame.audioLevel, continuesSpeech);
				}
			}
		} catch (error) {
			// The audio of this delta is lost: what follows it does not continue what preceded it.
			this.silenceSinceVoice = true;
			this.logError(`Failed to encode or forward audio delta:`, error);
		}
	}

	/**
	 * The server will end the session soon (Gemini's `goAway`, before its 60-minute cap). Close at the next
	 * pause (closeIfPaused): no translated speech playing and no source speech for GO_AWAY_QUIET_MS, which is
	 * well above the lag of the translation (see the constant). At the latest, close GO_AWAY_MARGIN_MS before the
	 * time the server named. The close is `remote`, so the owner reopens the direction at once on the next
	 * frame; the frames that arrive while the new session connects are buffered, not lost.
	 */
	private handleGoAway(timeLeftMs: number | undefined, timeLeftRaw: string | undefined): void {
		if (this.closeAtNextPause) return;
		this.closeAtNextPause = true;
		// The source may have spoken just before the goAway, so the quiet period starts now.
		this.lastSourceSpeechAt = Date.now();
		const deadlineMs = Math.max(0, (timeLeftMs ?? GO_AWAY_DEFAULT_TIME_LEFT_MS) - GO_AWAY_MARGIN_MS);
		const timeLeft = timeLeftMs !== undefined ? `${timeLeftMs} ms` : timeLeftRaw !== undefined ? `unreadable: ${JSON.stringify(timeLeftRaw)}` : 'not given';
		this.runtime.logger.info(
			`[${this.connectionId}] [${this.options.targetLanguage}] ${this.provider.name} will end the session for tag ${this.localTag} ` +
				`(time left: ${timeLeft}); closing at the next pause, at the latest in ${deadlineMs} ms`,
		);
		this.goAwayTimer = setTimeout(() => this.doClose(true, 'remote'), deadlineMs);
		unrefTimer(this.goAwayTimer);
		this.goAwayCheckTimer = setInterval(() => this.closeIfPaused(), GO_AWAY_CHECK_INTERVAL_MS);
		unrefTimer(this.goAwayCheckTimer);
	}

	/** After a goAway: close when no translated speech plays and the source has been quiet for GO_AWAY_QUIET_MS. */
	private closeIfPaused(): void {
		if (!this.closeAtNextPause || this.isClosed) return;
		if (this.talkActive || (this.pacer && this.pacer.queuedFrames > 0)) return;
		if (Date.now() - this.lastSourceSpeechAt < GO_AWAY_QUIET_MS) return;
		this.doClose(true, 'remote');
	}

	private handleProviderError(frame: unknown, message: string, errorType?: string): void {
		const provider = this.provider;
		this.logError(`${provider.name} sent error message for ${this.localTag}: ${describeErrorFrame(frame)}`);
		// xAI names a voice it does not know when answering session.update; learn it so the directions
		// that would use it fall back from their reopen on (see translate/voices.ts for the chain).
		const refusedVoice = provider.takesVoice ? refusedVoiceOf(message) : undefined;
		if (refusedVoice !== undefined && markVoiceRefused(refusedVoice)) {
			this.logError(
				`${provider.name} does not know voice '${refusedVoice}' (XAI_TRANSLATION_VOICES or XAI_TRANSLATION_VOICE); ` +
					`it is skipped from now on in this process: affected directions take the next voice of the list, ` +
					`else XAI_TRANSLATION_VOICE, else ${provider.name}'s default, from their reopen on`,
			);
		}
		this.runtime.writeMetric({
			name: `${provider.id}_api_error`,
			worker: 'opus-transcriber-proxy',
			errorType: refusedVoice !== undefined ? 'unknown_voice' : (errorType ?? 'api_error'),
		});
		// Notify before doClose() detaches the callbacks.
		this.onError?.(this.localTag, `${provider.name} service sent error message: ${describeErrorFrame(frame)}`);
		this.doClose(true, 'error');
	}

	/**
	 * Set the pacer's lead from how far ahead of real time the stream runs (no lead was configured): pace a
	 * stream that bursts, pass one through that keeps to about real time. Called after each push, so the
	 * return to passing through happens on the first frame pushed after the hold has run out.
	 */
	private followStream(pacer: MediaPacer<VoiceFrame>): void {
		const now = Date.now();
		if (pacer.aheadMs > PACE_PASS_THROUGH_MS) {
			if (this.pacedUntil === 0) {
				pacer.setLeadMs(DEFAULT_PACE_LEAD_MS);
				this.pacedSince = now;
				// The first time at info, so a direction's log shows which kind of stream it carries; a stream
				// with long gaps between its bursts goes back and forth, and those are counted at close.
				const line =
					`[${this.options.targetLanguage}] audio for tag ${this.localTag} is over ${PACE_PASS_THROUGH_MS} ms ahead of ` +
					`real time: pacing it at ${DEFAULT_PACE_LEAD_MS} ms`;
				if (this.pacedEntries++ === 0) this.runtime.logger.info(`[${this.connectionId}] ${line}`);
				else this.log(line);
			}
			this.pacedUntil = now + PACE_HOLD_MS;
		} else if (this.pacedUntil !== 0 && now >= this.pacedUntil) {
			this.pacedUntil = 0;
			this.pacedMsTotal += now - this.pacedSince;
			pacer.setLeadMs(PACE_PASS_THROUGH_MS);
			this.log(
				`[${this.options.targetLanguage}] audio for tag ${this.localTag} has stayed within ${PACE_PASS_THROUGH_MS} ms of real time ` +
					`for ${PACE_HOLD_MS / 1000} s: passing it through again`,
			);
		}
	}

	/**
	 * Forward one encoded voice frame to the bridge: stamp it, open the talk if none is active, re-arm the
	 * talk silence timer and emit it. Reached from the pacer's release (the normal path, at real time plus the
	 * lead) or directly when pacing is disabled. DTX frames never get here.
	 */
	private sendAudioFrame(opusFrame: Uint8Array, audioLevel: number, continuesSpeech: boolean): void {
		// The RtpTimestamper produces a monotonic RTP timestamp (inserting a real-silence gap when the
		// source idled longer than the buffered media — e.g. across the DTX frames the caller dropped) and a
		// uint16 RTP sequence number. JVB's Conference.handleMediaMessage reinterprets `media.chunk` as that
		// 16-bit RTP sequence number. A frame that continues the previous one's speech (see silenceSinceVoice)
		// gets no gap for arriving a little late: OpenAI streams about 400 ms chunks at about real time, and
		// several times a minute one comes 100-200 ms after the audio before it has played out, which as a
		// timestamp jump would be a hole in the middle of a word.
		const { timestamp, sequenceNumber: rtpSequenceNumber, bufferAheadMs, lateMs } = this.rtpTimestamper.nextFrameTimestamp(continuesSpeech);
		if (lateMs > 0) {
			this.lateFrames++;
			this.lateFramesMs += lateMs;
		}

		// First frame of a talk: emit the talk-start boundary at this frame's timestamp, and reset the run's
		// mediaInfo accumulators. The end-of-utterance handler emits the matching talk-stop. Uses its own flag
		// (not the debug-only firstOutputAt) so it works in production.
		if (!this.talkActive) {
			this.talkActive = true;
			this.talkStartTimestamp = timestamp;
			this.talkBytes = 0;
			this.log(`[${this.options.targetLanguage}] talk start tag=${this.localTag} ts=${timestamp}`);
			this.onTalkStart?.(this.localTag, timestamp);
		}
		this.lastFrameTimestamp = timestamp;
		this.talkBytes += opusFrame.length;
		// (Re)arm the silence timer against the MEDIA playout, not frame arrival: a provider may deliver faster than
		// real time (xAI: a phrase of several seconds in a few hundred ms; OpenAI: a 400 ms chunk at once), so the
		// consumer is still playing out buffered audio after the last frame arrives. Wait until that buffered media would finish playing (bufferAheadMs) plus
		// the silence margin before ending the talk. With the pacer in front, frames reach here at
		// most the lead ahead of playout, so bufferAheadMs stays within about a second; frames still queued in the pacer keep re-arming the timer as they
		// are released, so a talk cannot end while its audio is still waiting to go out.
		this.armTalkSilenceTimer(bufferAheadMs);

		const payload = bytesToBase64(opusFrame);

		// The mediajson wire-envelope sequence number is assigned by the proxy (per-WebSocket), not here.
		// Every frame that reaches here passed libopus's VAD (the caller drops DTX frames before pacing), hence vad = true.
		this.onAudioFrame?.(this.localTag, rtpSequenceNumber, timestamp, payload, audioLevel, /* vad */ true);
	}

	/**
	 * (Re)arm the end-of-talk silence timer. The /v1/realtime/translations endpoint streams output-audio and
	 * output-transcript deltas with no per-utterance boundary event, so a talk is ended once BOTH have gone silent:
	 * armed from each audio frame and (when transcripts are enabled) each transcript delta, so the audio sending-change
	 * and the transcript final stay aligned to one boundary and a trailing transcript is not orphaned.
	 *
	 * `playoutAheadMs` is how far the projected MEDIA playout extends beyond now: `bufferAheadMs` for an audio frame
	 * (so a faster-than-real-time burst isn't ended while the consumer is still playing it out), 0 for a transcript
	 * delta (text has no playout). The deadline is `now + playoutAheadMs + talkSilenceTimeoutMs`. A pending timer is
	 * only ever EXTENDED, never shortened — a zero-playout transcript delta must not cut a timer set from buffered
	 * audio; the talk ends at the later of the two streams' quiet points. Non-positive timeout disables inference.
	 */
	private armTalkSilenceTimer(playoutAheadMs: number): void {
		if (this.talkSilenceTimeoutMs <= 0) {
			return;
		}
		const deadline = Date.now() + playoutAheadMs + this.talkSilenceTimeoutMs;
		if (this.talkTimeout !== undefined && deadline <= this.talkDeadline) {
			return; // keep the later pending timer (don't let this source shorten it)
		}
		if (this.talkTimeout !== undefined) {
			clearTimeout(this.talkTimeout);
		}
		this.talkDeadline = deadline;
		this.talkTimeout = setTimeout(() => this.endTalk(), playoutAheadMs + this.talkSilenceTimeoutMs);
		unrefTimer(this.talkTimeout);
	}

	/**
	 * Emit the accumulated transcript for the run as the final, if any fragments are buffered, and reset the buffer.
	 * The /v1/realtime/translations endpoint sends no transcript-done event, so — like the audio talk-stop — the
	 * transcript is finalized at the silence boundary (and at close), emitting the concatenation of the run's
	 * fragment deltas with isInterim=false. (Buffer only grows when emitTranscripts is on.)
	 */
	private finalizePendingTranscript(): void {
		if (this.transcriptBuffer === '') {
			return;
		}
		// A provider that sends its own per-segment finals (xAI) owns finalization: publishing the buffered
		// deltas here as well would print the segment twice when the silence timer lands between the deltas
		// and the `updated` event. The deltas were already forwarded as interims; at close a segment whose
		// final never arrived is dropped rather than guessed.
		if (this.provider.serverTranscriptFinals) {
			this.transcriptBuffer = '';
			return;
		}
		// Trimmed: Gemini's fragments start with a space (" a todos."), so a run that starts mid-sentence would
		// otherwise give a final with a leading space. xAI's server finals are trimmed the same way.
		const transcript = this.transcriptBuffer.trim();
		this.transcriptBuffer = '';
		if (!transcript) return;
		this.log(`[${this.options.targetLanguage}] transcript final: ${transcript}`);
		this.onTranscription?.(transcript, this.options.targetLanguage, /* isInterim */ false);
	}

	/** Emit the talk-stop boundary if a talk is in progress. Idempotent (a no-op when no talk is active). */
	private endTalk(): void {
		if (this.talkTimeout !== undefined) {
			clearTimeout(this.talkTimeout);
			this.talkTimeout = undefined;
			this.talkDeadline = 0; // keep the invariant obvious: no pending timer ⇒ no live deadline
		}
		// Finalize the transcript at the same boundary (before the talkActive guard, so a pending interim is still
		// flushed at close even if no audio talk is active).
		this.finalizePendingTranscript();
		if (!this.talkActive) {
			return;
		}
		this.talkActive = false;
		// The stop below tells the bridge the source went silent here, so a frame after it starts a new run
		// after a gap, however soon it comes: it does not continue this talk's speech.
		this.silenceSinceVoice = true;
		// One past the end of the run: the last frame occupies [lastFrameTimestamp, lastFrameTimestamp + one frame),
		// so its exclusive end (the next contiguous packet's timestamp) marks where the talk stops.
		const stopTimestamp = this.lastFrameTimestamp + SAMPLES_PER_FRAME;
		// duration is the run's span on the media timeline: (stop - start) converted to ms at RTP_CLOCK_RATE. It
		// equals the [start, stop) interval the talk-start/stop timestamps bracket, so it includes any silence the
		// RtpTimestamper inserted mid-run. bytesSent is the total encoded Opus payload.
		const duration = Math.round((stopTimestamp - this.talkStartTimestamp) / (RTP_CLOCK_RATE / 1000));
		this.log(
			`[${this.options.targetLanguage}] talk stop tag=${this.localTag} ts=${stopTimestamp} ` +
				`bytes=${this.talkBytes} durationMs=${duration}`,
		);
		this.onTalkStop?.(this.localTag, stopTimestamp, { bytesSent: this.talkBytes, duration });
		// A pause a `goAway` may wait for (handleGoAway). doClose calls endTalk too; isClosed is set by then.
		this.closeIfPaused();
	}

	// Report the audio duration translated (appended to the provider) since the previous report. Fired on a
	// timer while open and once more at close to flush the remainder; the deltas sum to sentSamples / 24000.
	private reportUsageDelta(): void {
		const total = this.sentSamples;
		const deltaSamples = total - this.reportedSamples;
		if (deltaSamples <= 0) return;
		try {
			this.options.onUsageReport?.(deltaSamples / 24000, this.options.targetLanguage);
			// Advance only after a successful report so a throwing callback re-includes this delta on the
			// next timer tick. The final close() call has no next tick, so a throw there drops the last
			// delta — acceptable because reportTranslationUsage is synchronous and non-throwing.
			this.reportedSamples = total;
		} catch (err) {
			this.runtime.logger.error('onUsageReport callback failed', err as Error);
		}
	}

	/**
	 * Close the direction. `releaseQueuedAudio` false skips the burst of still-queued translated audio at close,
	 * for an owner that knows nobody can hear it (the bridge socket closed, the synthetic source was removed).
	 */
	close(releaseQueuedAudio = true): void {
		this.doClose(false, 'local', releaseQueuedAudio);
	}

	private doClose(notify: boolean, reason: TranslatorCloseReason, releaseQueuedAudio = true): void {
		if (this.isClosed) {
			return;
		}
		this.isClosed = true;

		if (this.handshakeTimer !== undefined) {
			clearTimeout(this.handshakeTimer);
			this.handshakeTimer = undefined;
		}
		if (this.goAwayTimer !== undefined) {
			clearTimeout(this.goAwayTimer);
			this.goAwayTimer = undefined;
		}
		if (this.goAwayCheckTimer !== undefined) {
			clearInterval(this.goAwayCheckTimer);
			this.goAwayCheckTimer = undefined;
		}
		if (this.idleTimer !== undefined) {
			clearInterval(this.idleTimer);
			this.idleTimer = undefined;
		}
		if (this.stallTimer !== undefined) {
			clearTimeout(this.stallTimer);
			this.stallTimer = undefined;
		}

		// Stop the periodic usage timer and flush the final remaining delta for this direction. Every
		// teardown path (proxy reconcile, ws close, error) funnels through here, and the isClosed guard
		// above ensures this runs once. onUsageReport lives on options (not detached below), so it
		// survives the teardown; reportUsageDelta no-ops when nothing new has been translated.
		if (this.usageReportTimer) {
			clearInterval(this.usageReportTimer as unknown as number);
			this.usageReportTimer = undefined;
		}
		this.reportUsageDelta();

		// Audio still queued in the pacer goes out now, at once, while onAudioFrame is still attached: releasing it
		// at real time would take time this connection no longer has (its owner may be replacing it on the same
		// tag), and dropping it would lose the end of the phrase the provider closed on, or the tail of a reopen
		// after a provider drop. A burst at close is the pre-pacer behaviour for this tail, capped at what a
		// client's jitter buffer holds (FLUSH_AT_CLOSE_MAX_FRAMES; a longer burst would be partly discarded by
		// the client anyway, so the proxy drops the rest and says so); the talk stop below then covers the
		// phrase. The owner skips the burst when the bridge socket is gone or the source was removed.
		if (this.pacer) {
			const queued = this.pacer.queuedFrames;
			const released = releaseQueuedAudio ? this.pacer.flush(FLUSH_AT_CLOSE_MAX_FRAMES) : 0;
			const dropped = queued - released;
			if (dropped > 0 && releaseQueuedAudio) {
				// Lost with a listener present, like an overflow drop; the no-listener case is not a loss.
				this.metricBatcher.increment({ name: 'translation_paced_frames_dropped', worker: 'opus-transcriber-proxy', errorType: 'close', count: dropped });
			}
			if (queued > 0) {
				const line =
					`[${this.connectionId}] [${this.options.targetLanguage}] tag ${this.localTag} closing (${reason}) with ` +
					`${(queued * FRAME_DURATION_MS) / 1000} s of translated audio still queued: released ${released} frame(s) at once` +
					(dropped > 0 ? `, dropped ${dropped}` : '') +
					(!releaseQueuedAudio ? ' (no listener)' : '');
				if (dropped > 0 && releaseQueuedAudio) this.runtime.logger.warn(line);
				else this.runtime.logger.info(line);
			}
			if (this.pacedSendFailures > 0) {
				this.logError(`[${this.connectionId}] [${this.options.targetLanguage}] tag ${this.localTag}: ${this.pacedSendFailures} paced frame(s) failed to send`);
			}
			if (this.pacerFramesDropped > 0) {
				this.runtime.logger.warn(
					`[${this.connectionId}] [${this.options.targetLanguage}] tag ${this.localTag} dropped ` +
						`${(this.pacerFramesDropped * FRAME_DURATION_MS) / 1000} s of translated audio in total because it ran more than ` +
						`${(MAX_PACED_FRAMES * FRAME_DURATION_MS) / 1000} s behind real time`,
				);
			}
			this.pacer.close();
		}

		if (this.lateFrames > 0) {
			// Waits of up to half a second inside a talk, with no silence from the provider: a chunk delivered
			// behind real time, or, on a provider that sends nothing between phrases, a short pause. A few a
			// minute is OpenAI's normal delivery; one per chunk is a provider running slower than real time.
			this.runtime.logger.info(
				`[${this.connectionId}] [${this.options.targetLanguage}] tag ${this.localTag}: ${this.lateFrames} chunk(s) came late within a ` +
					`talk, ${this.lateFramesMs} ms in total, and were stamped as contiguous`,
			);
		}
		if (this.adaptivePacing && this.pacedEntries > 0) {
			// With no lead configured: how the direction's audio was released. No line means it was passed
			// through as it arrived throughout.
			const pacedMs = this.pacedMsTotal + (this.pacedUntil !== 0 ? Date.now() - this.pacedSince : 0);
			this.runtime.logger.info(
				`[${this.connectionId}] [${this.options.targetLanguage}] tag ${this.localTag}: audio ran over ${PACE_PASS_THROUGH_MS} ms ahead of ` +
					`real time and was paced ${this.pacedEntries} time(s), ${Math.round(pacedMs / 1000)} s in all` +
					(this.pacedUntil !== 0 ? ' (paced at close)' : ' (passing through at close)'),
			);
		}

		// Close any talk still in progress so a receiver isn't left believing the source is still sending after the
		// connection goes away. Fired while onTalkStop is still attached, before the detach below.
		this.endTalk();

		// Detach callbacks before teardown so a late provider event firing during close() can't re-emit on the
		// proxy. Keep onClosed locally so we can notify exactly once after everything is torn down.
		const onClosed = this.onClosed;
		this.onClosed = undefined;
		this.onError = undefined;
		this.onTranscription = undefined;
		this.onAudioFrame = undefined;
		this.onTalkStart = undefined;
		this.onTalkStop = undefined;

		this.connectionStatus = 'closed';
		this.decoderStatus = 'closed';
		this.encoderStatus = 'closed';

		this.metricBatcher.flush();
		this.opusDecoder?.free();
		this.opusDecoder = undefined;
		this.opusEncoder?.free();
		this.opusEncoder = undefined;
		this.providerWebSocket?.close();
		this.providerWebSocket = undefined;

		if (notify) {
			onClosed?.(this.localTag, reason);
		}
	}
}
