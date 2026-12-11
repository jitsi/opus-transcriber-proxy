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

/**
 * Generates the RTP timestamp and 16-bit RTP sequence number for an outbound
 * stream of fixed-duration (20 ms) audio frames, mapping a bursty, not-quite-
 * real-time source (the OpenAI translation output) onto a single continuous RTP
 * timeline.
 *
 * The hard requirement is **monotonicity**: the timestamp returned by
 * {@link nextFrameTimestamp} never decreases, no matter how the source delivers
 * audio. A source may deliver faster than real time (xAI: seconds of audio in a
 * few hundred ms; OpenAI: a 400 ms chunk at once), and successive utterances are
 * separated by real silence.
 * Naively resetting the timestamp from a wall clock at each utterance would let a
 * burst-ahead media position jump backwards on the next utterance — invalid RTP.
 *
 * The model is a **media-playout clock**: {@link playoutEndWall} tracks the
 * wall-clock instant at which the media emitted so far would finish playing.
 * Each frame advances it by one frame duration (the media's own clock), NOT by
 * how long emitting took. For each new frame we compare `now` to that playout
 * end:
 *
 *   - `now <= playoutEndWall` — the source is still ahead of (or at) real time
 *     (a burst, or steady streaming). No gap: the frame is contiguous with the
 *     previous one. This makes two OpenAI chunks arriving 1 s apart, each
 *     shorter than the audio already buffered, produce one uninterrupted stream.
 *   - `now - playoutEndWall > gapThresholdMs` — the source went idle for longer
 *     than the buffered media (a real pause between utterances). Insert that
 *     silence as a proportional jump in the RTP timestamp, so a 10 s gap between
 *     utterances is reflected as ~10 s of RTP time rather than being collapsed.
 *     The exception is a frame the caller knows to continue the previous one's
 *     speech, which was only delivered late: see {@link nextFrameTimestamp}.
 *
 * `gapThresholdMs` swallows scheduling jitter so near-real-time delivery does
 * not sprinkle the stream with tiny spurious gaps. The sequence number is an
 * independent uint16 counter that wraps, matching JVB's reinterpretation of
 * `media.chunk` as a 16-bit RTP sequence number.
 */
export const RTP_CLOCK_RATE = 48000;
export const FRAME_DURATION_MS = 20;

export interface RtpTimestamperOptions {
	/** RTP clock rate in Hz. Default 48000 (the rate JVB expects on the return path). */
	clockRate?: number;
	/** Media frame duration in ms. Default 20. */
	frameDurationMs?: number;
	/**
	 * Minimum idle (ms past the buffered media) before a silence gap is inserted.
	 * Below this, delivery jitter is treated as contiguous. Default 100.
	 */
	gapThresholdMs?: number;
	/**
	 * Longest idle (ms past the buffered media) that a frame the caller says continues the previous one's
	 * speech is taken as late delivery and not as silence (see `nextFrameTimestamp`). Default 500.
	 */
	lateToleranceMs?: number;
	/** Injectable wall clock (ms). Defaults to Date.now. Override in tests. */
	now?: () => number;
}

export interface RtpFrameTiming {
	/** Monotonically non-decreasing RTP timestamp (in clockRate ticks). */
	timestamp: number;
	/** uint16 RTP sequence number (wraps at 0xffff). */
	sequenceNumber: number;
	/**
	 * How far ahead of real time the emitted media is buffered, in ms: the wall-clock interval from now until the
	 * media emitted through this frame would finish playing (`playoutEndWall - now`, clamped at 0). Because the
	 * source (OpenAI) streams faster than real time, this is typically well above one frame — the consumer plays the
	 * burst out over media time. Callers use it to schedule end-of-stream work against the media playout, not against
	 * frame arrival.
	 */
	bufferAheadMs: number;
	/**
	 * The idle time (ms) this frame was allowed as late delivery, with no gap inserted (see
	 * `nextFrameTimestamp`); 0 for every other frame. For the caller to count: each such frame moves the
	 * receiver's playout later by this much.
	 */
	lateMs: number;
}

export class RtpTimestamper {
	private readonly clockRate: number;
	private readonly frameDurationMs: number;
	private readonly samplesPerFrame: number;
	private readonly gapThresholdMs: number;
	private readonly lateToleranceMs: number;
	private readonly now: () => number;

	private nextTimestamp = 0;
	private sequenceNumber = -1;
	/** Wall-clock instant at which the media emitted so far finishes playing. */
	private playoutEndWall: number | undefined = undefined;

	constructor(options: RtpTimestamperOptions = {}) {
		this.clockRate = options.clockRate ?? RTP_CLOCK_RATE;
		this.frameDurationMs = options.frameDurationMs ?? FRAME_DURATION_MS;
		this.samplesPerFrame = Math.round((this.clockRate / 1000) * this.frameDurationMs);
		this.gapThresholdMs = options.gapThresholdMs ?? 100;
		this.lateToleranceMs = options.lateToleranceMs ?? 500;
		this.now = options.now ?? Date.now;
	}

	/**
	 * Compute the RTP timing for the next 20 ms frame. Inserts a silence gap when
	 * the source idled longer than the audio already buffered for playout, and is
	 * guaranteed monotonic in the timestamp.
	 *
	 * `continuesSpeech` says the source produced no silence between the previous frame and this one: the
	 * two are adjacent in the source's own audio. Idle time before such a frame is then late delivery, not
	 * a pause (a source that streams at about real time in chunks is late by more than the gap threshold several times a minute), and
	 * up to `lateToleranceMs` of it inserts no gap: the frame keeps the next contiguous timestamp, so a
	 * receiver's jitter buffer treats it as a late packet, plays everything and adapts, where a timestamp
	 * jump would make it play a hole in the middle of a word. Playout is re-anchored to now, since the
	 * receiver's playout has slipped by the wait; the lateness is not made up later, so after such frames
	 * the RTP timeline runs behind the wall clock by their sum (reported per frame as `lateMs`). Beyond the
	 * tolerance the idle time is a gap as usual.
	 */
	nextFrameTimestamp(continuesSpeech = false): RtpFrameTiming {
		const now = this.now();
		if (this.playoutEndWall === undefined) {
			this.playoutEndWall = now;
		}

		const idleMs = now - this.playoutEndWall;
		let lateMs = 0;
		if (idleMs > this.gapThresholdMs && continuesSpeech && idleMs <= this.lateToleranceMs) {
			lateMs = idleMs;
			this.playoutEndWall = now;
		} else if (idleMs > this.gapThresholdMs) {
			// Source was silent longer than the buffered media — advance the RTP
			// timeline by the real gap and re-anchor playout to now.
			this.nextTimestamp += Math.round((idleMs / 1000) * this.clockRate);
			this.playoutEndWall = now;
		}

		const timestamp = this.nextTimestamp;
		this.nextTimestamp += this.samplesPerFrame;
		this.playoutEndWall += this.frameDurationMs;

		this.sequenceNumber = (this.sequenceNumber + 1) & 0xffff;
		// How long from now until the media buffered so far (through this frame) finishes playing.
		const bufferAheadMs = Math.max(0, this.playoutEndWall - now);
		return { timestamp, sequenceNumber: this.sequenceNumber, bufferAheadMs, lateMs };
	}
}
