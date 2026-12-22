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

import { MediaPacer } from './MediaPacer';
import { closeReason } from './agent/closeReason';
import { describeClose } from './closeEvent';
import { AgentFanIn, defaultAgentFanIn } from './agent/fanIn';
import { AgentMixer } from './agent/mix/Mixer';
import { describeMixConfig, ResolvedMixConfig, resolveMixConfig } from './agent/mixConfig';
import { AgentEncoding, opusPacketDurationMs } from './agent/mediaFormat';
import type { AgentChatMessage } from './agent/chatStream';
import type { AgentFailureCode, ChatPostResult } from './agent/ProvisioningClient';
import { computeAudioLevel } from './OpusEncoder/audioLevel';
import { RtpTimestamper, RTP_CLOCK_RATE, FRAME_DURATION_MS } from './RtpTimestamper';
import { bytesToBase64, base64ToBytes } from './translate/base64';
import { Emitter } from './translate/emitter';
import { unrefTimer } from './translate/timers';
import { ChunkOrder } from './translate/chunkOrder';
import { wireInteger } from './translate/wireInteger';
import type { IOpusDecoder } from './OpusDecoder/opusTypes';
import type { IOpusEncoder } from './OpusEncoder/opusEncoderTypes';
import type { IWebSocket, TranslationRuntime } from './translate/runtime';

// RTP ticks per 20 ms frame (48000 Hz); the talk-stop timestamp is one frame past the last frame's.
const SAMPLES_PER_FRAME = (RTP_CLOCK_RATE * FRAME_DURATION_MS) / 1000;

// The PCM format spoken on the customer leg (both directions). 24 kHz matches the Opus codec
// pipeline used by the translation path (no resampling step); voice-agent frameworks (e.g.
// Pipecat) resample internally as needed. TODO(MVP gap): offer 16 kHz via the Resampler.
export const AGENT_PCM_SAMPLE_RATE = 24000;
const AGENT_MEDIA_FORMAT = { encoding: 'audio/l16', sampleRate: AGENT_PCM_SAMPLE_RATE, channels: 1 };
// Opus on the customer leg: RTP Opus packets as the bridge exports them, relayed without decoding.
const AGENT_OPUS_MEDIA_FORMAT = { encoding: 'audio/opus', sampleRate: RTP_CLOCK_RATE, channels: 1 };
// libopus emits a packet of at most 2 bytes for a DTX (silence) frame.
const MAX_OPUS_DTX_PACKET_BYTES = 2;
// RFC 6716 §3.2.1: one Opus frame is at most 1275 bytes, and a 20 ms packet from an encoder is one frame.
const MAX_OPUS_PACKET_BYTES = 1275;
// RFC 6464 level at or above which a decoded agent packet is silence: encoded digital silence and libopus's
// comfort-noise refreshes decode to about -100..-117 dBov, speech to well above -90.
const OPUS_SILENCE_LEVEL = 95;

// Wire-protocol identity in `info`; bump major only on a breaking change (see AGENT_PROTOCOL.md).
export const AGENT_PROTOCOL = 'jitsi-agent-media';
export const AGENT_PROTOCOL_VERSION = '1.3';
/** The one tag the `mix` fan-in's audio arrives on. A participant source is `<endpointId>-a<n>`, so it cannot collide. */
export const AGENT_MIX_TAG = 'mix';
/** A change of the mixed set is logged at most this often; the changes in between are counted. */
const MIX_LOG_INTERVAL_MS = 2000;

/** Application close code on the bridge leg after the agent's `end`: the session is over, not to be redialed. */
export const CLOSE_CODE_AGENT_ENDED = 4001;
/**
 * Application close code on the bridge leg when the dial to the customer endpoint failed, or the agent broke the
 * media contract: redialing would repeat it.
 */
export const CLOSE_CODE_ENDPOINT_UNREACHABLE = 4002;

/** The reason of a dial that got no HTTP answer, and of one to a host the deployment denies (server.ts). */
export const ENDPOINT_UNREACHABLE = 'endpoint unreachable';

/** A short, stable reason for a failed dial, fitting the 123-byte WebSocket close reason. */
export function dialFailureReason(message: string): string {
	const refused = /Unexpected server response: (\d+)/.exec(message);
	// The raw error names the addresses and ports the relay tried, so it stays in the local log.
	return closeReason(refused ? `endpoint refused: HTTP ${refused[1]}` : ENDPOINT_UNREACHABLE);
}

// Bounds on buffering while the codecs / customer socket initialise (mirrors TranslatorConnection).
const MAX_PENDING_OPUS_FRAMES = 500; // ~10 s of 20 ms frames per source
const MAX_PENDING_PCM_BYTES = AGENT_PCM_SAMPLE_RATE * 2 * 10; // 10 s of return PCM
const MAX_PENDING_ENDPOINT_MESSAGES = 1000; // JSON messages queued before the customer socket opens
const MAX_QUEUED_AGENT_FRAMES = 3000; // 60 s of agent audio waiting in the pacer
/** What the pacer queues per 20 ms of agent audio: the encoded Opus packet and its RFC 6464 level. */
interface AgentReturnFrame {
	payload: Uint8Array;
	audioLevel?: number;
	/** The agent's speech was not broken off between the previous queued frame and this one (see `dropSinceVoice`). */
	continuesSpeech: boolean;
}
/** WebSocket close code towards the agent when it broke the media contract. */
const CLOSE_CODE_POLICY_VIOLATION = 1008;

const DEFAULT_CHAT_MAX_TEXT_BYTES = 4096;
const DEFAULT_CHAT_MAX_POSTS_PER_MINUTE = 20;
const CHAT_RATE_WINDOW_MS = 60_000;
/** The agent's chat messages go to the meeting one at a time, in the order written; this many may be unanswered. */
const MAX_CHAT_POSTS_WAITING = 16;
/** The longest the `ended` report waits for chat that the agent wrote before its `end`. */
const CHAT_END_WAIT_MS = 10_000;
/** The longest id of the message an agent answers, in UTF-8 bytes, as the meeting takes it. */
const MAX_CHAT_MESSAGE_ID_BYTES = 128;
const utf8 = new TextEncoder();

/** What became of a chat message, for counting (`chatEvent`). */
export type AgentChatEvent =
	| 'delivered'
	| 'posted'
	| 'dropped_off'
	| 'dropped_invalid'
	| 'dropped_rate_limited'
	| 'dropped_backlog'
	| 'dropped_refused'
	| 'dropped_failed';

/** The room's chat for an agent invited with it: the host reads the meeting's chat and writes to it. */
export interface AgentChatOptions {
	/** Starts the room's chat for the session. Called once, when the agent's socket opens. */
	open(onMessage: (message: AgentChatMessage) => void): { close(): void };
	/** Writes to the room's chat as the agent. One attempt: it is never repeated here. */
	post(text: string, inReplyTo?: string): Promise<ChatPostResult>;
	/** The longest text the agent may write, in UTF-8 bytes. Default 4096. */
	maxTextBytes?: number;
	/** How many messages the agent may write a minute. Default 20. */
	maxPostsPerMinute?: number;
}

export interface AgentProxyOptions {
	/** The customer's WebSocket endpoint to dial out to. */
	endpointUrl: string;
	/** Identify the dial to a customer server hosting many bots; carried in `info`. */
	agentId?: string;
	conference?: string;
	meetingId?: string;
	/**
	 * Opens the outbound WebSocket to the customer endpoint. Injected by the host (server.ts uses
	 * `ws` with forwarded auth headers); NOT the runtime's OpenAI-shaped factory, whose bearer-token
	 * handling is OpenAI-specific.
	 */
	createEndpointWebSocket: (url: string) => IWebSocket;
	/** Opaque provisioning metadata echoed to the customer in `start.customParameters`. */
	customParameters?: Record<string, unknown>;
	/** How much agent audio (ms) may be released ahead of real time. Default 200. */
	paceLeadMs?: number;
	/** The customer-leg encoding the invite asked for. Default `audio/l16`. */
	encoding?: AgentEncoding;
	/** Which participants' audio the agent hears (see [AgentFanIn]). Default: [defaultAgentFanIn]. */
	fanIn?: AgentFanIn;
	/** The `mix` fan-in's options in effect (see `agent/mixConfig.ts`). Default: every option at its default. */
	mix?: ResolvedMixConfig;
	/** Set for an agent invited with chat. Unset, `info` has no `chat` and what the agent writes is dropped. */
	chat?: AgentChatOptions;
}

/** Per-participant-source state: decodes the bridge's Opus into PCM for the customer leg. */
interface SourceState {
	decoder?: IOpusDecoder<typeof AGENT_PCM_SAMPLE_RATE>;
	decoderStatus: 'pending' | 'ready' | 'failed';
	pendingFrames: Uint8Array[];
	/** Per-source chunk counter on the customer leg. */
	chunk: number;
	/** The last timestamp seen from the bridge, passed through to the customer leg. */
	lastTimestamp: number;
	/** Opus mode: added to the bridge's chunk, so that the customer's numbering never starts again (forwardOpus). */
	chunkOffset: number;
	/** Opus mode: the highest chunk sent to the customer. */
	lastSentChunk?: number;
	/** Opus mode: the bridge sent `start` for the source again, so its numbering starts again with the next packet. */
	chunkRestarted?: boolean;
	/** Opus mode: the order of the bridge's chunks, to see a numbering that started again with no `start`. */
	chunkOrder: ChunkOrder;
	warnedChunkRestart?: boolean;
	/** Once-only warnings for this source. */
	warnedDroppingFailed?: boolean;
	warnedPendingFull?: boolean;
}

/** The endpoint by host only: its path and query may carry the customer's credentials. */
function endpointHost(url: string): string {
	try {
		return new URL(url).hostname;
	} catch {
		return '<invalid url>';
	}
}

/** A message queued for the customer until its socket opens; control messages are never dropped, media is. */
interface PendingEndpointMessage {
	event: string;
	serialized: string;
}

/**
 * Bridges a single `/agent` WebSocket (the bridge's voice-agent connect) to the customer's agent
 * server:
 *
 *  - Bridge → customer: every exported source's Opus is decoded to PCM16 mono 24 kHz and forwarded
 *    as mediajson `media` events (per-source `start` announcements carry the format and the
 *    provisioning metadata).
 *  - Customer → bridge: `media` events (base64 PCM16 24 kHz, any chunking) are Opus-encoded (DTX),
 *    paced to ~real time (see [MediaPacer]) and returned tagged with the agent's synthetic source
 *    name (from the bridge's `sources.requests`), with talk boundaries inferred from DTX silence
 *    exactly like the translation path.
 *  - `clear` (barge-in) drops the un-released part of the agent's audio; `mark` checkpoints are
 *    echoed back once the pacer releases past them.
 *  - With `audio/opus` neither direction is transcoded: participant packets go out as exported, and the
 *    agent's 20 ms packets are paced and returned as sent. Only the agent's single stream is decoded,
 *    for the audio level the bridge's speaker detection needs.
 *  - Chat, for an agent invited with it: each message of the room's public chat that the meeting passes on goes
 *    to the customer as a `chat` event, and a `chat` event from the customer is written to the room. Neither
 *    waits for audio: a message is not paced, and `clear` drops none.
 *  - The bridge's `speakers` events (exported sources in recent-speaker order, the dominant speaker first)
 *    are passed on to the customer. With the `dominant` fan-in only the first listed source's audio is
 *    forwarded, so the agent hears one speaker at a time without measuring levels itself. With the `mix` fan-in
 *    every source the bridge forwards is decoded and summed into one stream on the tag `mix` (see [AgentMixer]).
 *
 * A failure on the customer leg closes the bridge socket: the bridge's Exporter reconnects with
 * backoff, which re-dials the customer endpoint (session-level retry for free).
 */
export class AgentProxy extends Emitter {
	private readonly ws: IWebSocket;
	private readonly options: AgentProxyOptions;

	/** Per-dial id, so the customer can tell a redial from a new session. */
	private readonly sessionId = globalThis.crypto.randomUUID();
	private readonly runtime: TranslationRuntime;

	private readonly sources = new Map<string, SourceState>();

	/** Opus on the customer leg (no transcoding); otherwise PCM16. */
	private readonly opus: boolean;
	private readonly fanIn: AgentFanIn;
	/** Exported sources in recent-speaker order as the bridge last reported them; undefined until it has. */
	private speakers?: string[];
	private speakersSilence = false;
	private warnedNoSpeakers = false;
	/** The `mix` fan-in: sums the sources into one stream. Unset in every other fan-in. */
	private mixer?: AgentMixer;
	private readonly mixConfig?: ResolvedMixConfig;
	private mixStartSent = false;
	private mixChunk = 0;
	/** The tags in a talk in the mix, as last reported to the customer. */
	private mixed: string[] = [];
	private mixLoggedAt = -Infinity;
	private mixChangesSkipped = 0;
	private readonly mediaFormat: Record<string, unknown>;
	/** Opus mode: decodes the agent's packets for their audio level only. */
	private levelDecoder?: IOpusDecoder<typeof AGENT_PCM_SAMPLE_RATE>;
	private levelDecoderReady = false;
	private warnedPacerFull = false;
	/** How the customer socket is closed, when not normally. */
	private endpointClose?: { code: number; reason: string };

	/** The agent's synthetic source name, from the bridge's `sources.requests`. */
	private agentTag?: string;

	private endpointWs?: IWebSocket;
	private endpointStatus: 'pending' | 'connected' | 'failed' | 'closed' = 'pending';
	private pendingEndpointMessages: PendingEndpointMessage[] = [];
	private warnedPendingEndpointFull = false;
	private warnedReturnPcmFull = false;
	/** A session ends once: `failed` or `ended`, whichever comes first; later terminal events are not reported. */
	private terminalReported = false;

	private encoder?: IOpusEncoder;
	private encoderStatus: 'pending' | 'ready' | 'failed' = 'pending';
	private pendingReturnPcm: Uint8Array = new Uint8Array(0);

	private readonly rtpTimestamper = new RtpTimestamper();
	/**
	 * Whether the agent's speech was broken off since the last queued frame: a silence frame, a barge-in,
	 * audio dropped (at the queue's cap, while the encoder initialises, for want of a tag) or lost to an
	 * encode failure, the end of the talk, or no frame queued yet. A frame with this unset continues the
	 * previous one's speech, so the timestamper takes a late arrival (up to its 500 ms tolerance, and only
	 * while the talk is open) as late and not as a pause (`RtpTimestamper.nextFrameTimestamp`): an agent
	 * that streams speech in chunks at about real time would otherwise be heard with a hole wherever a
	 * chunk came over 100 ms late. An agent that stops sending for a short pause, where the contract asks
	 * for digital silence, has that pause taken as lateness too; the pause is still heard, as concealment
	 * and not as marked silence. The flag is read when a frame is queued, while the talk ends when frames are
	 * released: a queued frame cannot outlive its talk, because every release re-arms the talk timer, and
	 * that, not the timestamper, is what keeps the rule to an open talk.
	 */
	private dropSinceVoice = true;
	/** A frame was dropped at its release (no tag yet): the next one released does not continue the last sent. */
	private droppedAtRelease = false;
	/** Frames stamped as late and not as a pause (`RtpFrameTiming.lateMs`), and their total lateness; logged at close. */
	private lateFrames = 0;
	private lateFramesMs = 0;
	private readonly pacer: MediaPacer<AgentReturnFrame>;

	/** Monotonic mediajson wire-envelope sequence for bridge-bound messages. */
	private envelopeSequenceNumber = 0;
	/** Monotonic mediajson wire-envelope sequence for customer-bound messages. */
	private endpointSequenceNumber = 0;

	private talkActive = false;
	private talkStartTimestamp = 0;
	private lastFrameTimestamp = 0;
	private talkBytes = 0;
	private talkTimeout?: ReturnType<typeof setTimeout>;
	private readonly talkSilenceTimeoutMs: number;

	/** The room's chat, from the customer socket's open to the session's close. */
	private chatHandle?: { close(): void };
	/** The agent's chat messages on their way to the meeting, one after the other. It never rejects. */
	private chatPosts: Promise<void> = Promise.resolve();
	/** How many of them are unanswered: the one in flight and those behind it. */
	private chatPostsWaiting = 0;
	private chatWindowStart = -Infinity;
	private chatWindowPosts = 0;
	private warnedChatRate = false;
	private warnedChatBacklog = false;
	private saidChatOff = false;
	private saidChatInvalid = false;

	private isClosed = false;

	constructor(ws: IWebSocket, options: AgentProxyOptions, runtime: TranslationRuntime) {
		super();
		this.ws = ws;
		this.options = options;
		this.runtime = runtime;
		this.talkSilenceTimeoutMs = runtime.config.talkSilenceTimeoutMs ?? 350;
		this.opus = options.encoding === 'audio/opus';
		// A mix is decoded audio. The dial resolution refuses `mix` with Opus, so this pair is a caller's mistake;
		// per-source is then what is delivered, and so what `info` announces.
		const mixWithOpus = options.fanIn === 'mix' && this.opus;
		this.fanIn = mixWithOpus ? 'per-source' : (options.fanIn ?? defaultAgentFanIn(options.encoding));
		this.mediaFormat = this.opus ? AGENT_OPUS_MEDIA_FORMAT : AGENT_MEDIA_FORMAT;
		this.pacer = new MediaPacer<AgentReturnFrame>({
			leadMs: options.paceLeadMs,
			onFrame: ({ payload, audioLevel, continuesSpeech }) => this.sendAgentFrame(payload, continuesSpeech, audioLevel),
		});
		this.pacer.onMark = (name) => this.sendToEndpoint({ event: 'mark', mark: { name } });
		this.pacer.onError = (error) => this.runtime.logger.error('agent: failed to send a paced frame', error as Error);

		if (mixWithOpus) {
			this.runtime.logger.error('agent: the mix fan-in needs PCM on the customer leg; using the per-source fan-in instead');
		} else if (this.fanIn === 'mix') {
			this.mixConfig = options.mix ?? resolveMixConfig();
			this.runtime.logger.info(`agent: mix ${describeMixConfig(this.mixConfig)}`);
			// With `continuous` the mixer's clock starts here, before the customer socket is open: the frames
			// until then wait in the endpoint queue like any other media.
			this.mixer = new AgentMixer({
				config: this.mixConfig.config,
				createDecoder: () => this.runtime.createOpusDecoder({ sampleRate: AGENT_PCM_SAMPLE_RATE, channels: 1 }),
				logger: this.runtime.logger,
				onFrame: (pcm, rtpTimestamp) => this.sendMixFrame(pcm, rtpTimestamp),
				onMixedChange: (tags) => this.handleMixedChange(tags),
				onStats: (delta) => this.emit('mixStats', delta),
				onMetric: (name, errorType) =>
					this.runtime.writeMetric({ name, worker: 'opus-transcriber-proxy', ...(errorType !== undefined ? { errorType } : {}) }),
				onFatal: (reason) => {
					// As when the return path's encoder fails: closing lets the bridge redial, and the failure shows.
					this.emit('error', `mix: ${reason}`);
					this.close();
				},
			});
		}

		this.ws.addEventListener('close', (event) => {
			if (!this.isClosed) {
				this.runtime.logger.info(`agent: bridge WebSocket closed: ${describeClose(event)}`);
			}
			this.close();
		});
		this.ws.addEventListener('error', (event) => {
			const message = (event as { message?: string }).message ?? 'WebSocket error';
			this.runtime.logger.error(`AgentProxy bridge WebSocket error: ${message}`);
		});
		this.ws.addEventListener('message', (event) => this.handleBridgeMessage(event.data));

		if (this.opus) {
			this.initializeLevelDecoder();
		} else {
			this.initializeEncoder();
		}
		// Deferred to a microtask so the host has wired the 'error'/'closed' handlers by the time a
		// synchronous connect failure (e.g. malformed URL) can fire.
		queueMicrotask(() => this.connectEndpoint());

		const info = this.runtime.buildServerInfo();
		if (info !== undefined) {
			try {
				this.ws.send(JSON.stringify(info));
			} catch (error) {
				this.runtime.logger.error('Failed to send server info on /agent:', error);
			}
		}
	}

	/** Tear down both legs and all codec/pacer state. Idempotent. */
	close(code?: number, reason?: string): void {
		if (this.isClosed) {
			return;
		}
		this.isClosed = true;
		this.endTalk();
		this.pacer.close();
		if (this.lateFrames > 0) {
			// Waits of up to half a second inside a talk, with no silence sent: an agent that streams speech a
			// little behind real time, or one that stops sending for short pauses where the contract asks for
			// digital silence. Each moves the listener's playout later by its length.
			this.runtime.logger.info(
				`agent: ${this.lateFrames} frame(s) of agent audio came late within a talk, ${this.lateFramesMs} ms in total, and were stamped as contiguous`,
			);
		}
		if (this.mixer) {
			this.mixer.close();
			const stats = this.mixer.stats;
			this.runtime.logger.info(`agent: mix ended: ${Object.entries(stats).map(([name, value]) => `${name}=${value}`).join(' ')}`);
			// What was counted since the last periodic report (see AgentMixerOptions.onStats).
			this.emit('mixStats', this.mixer.takeStatsDelta());
		}
		if (this.talkTimeout !== undefined) {
			clearTimeout(this.talkTimeout);
			this.talkTimeout = undefined;
		}
		for (const state of this.sources.values()) {
			state.decoder?.free();
		}
		this.sources.clear();
		this.encoder?.free();
		this.levelDecoder?.free();
		const chatHandle = this.chatHandle;
		this.chatHandle = undefined;
		try {
			chatHandle?.close();
		} catch (error) {
			this.runtime.logger.warn(`agent: closing the chat failed: ${error instanceof Error ? error.name : typeof error}`);
		}
		try {
			this.endpointWs?.close(this.endpointClose?.code, this.endpointClose?.reason);
		} catch {
			// already closing/closed
		}
		try {
			this.ws.close(code, reason);
		} catch {
			// already closing/closed
		}
		this.emit('closed');
	}

	// ---------------------------------------------------------------- bridge leg

	private handleBridgeMessage(data: unknown): void {
		let message: any;
		try {
			message = JSON.parse(data as string);
		} catch {
			return;
		}
		if (!message || typeof message !== 'object') {
			return;
		}

		switch (message.event) {
			case 'ping': {
				const pong: { event: string; id?: number } = { event: 'pong' };
				if (typeof message.id === 'number') {
					pong.id = message.id;
				}
				this.ws.send(JSON.stringify(pong));
				break;
			}
			case 'sources':
				this.handleSources(message.requests ?? []);
				break;
			case 'speakers':
				this.handleSpeakers(message);
				break;
			case 'start': {
				// Per-source stream announcement from the bridge. The exported audio is always Opus 48k;
				// the customer-leg start is sent when the source's first media arrives (ensureSource).
				this.runtime.logger.info(`agent: bridge start for tag ${message.start?.tag}`);
				if (typeof message.start?.tag === 'string') {
					// For a source already in the mix this is a new stream under the same name: its numbering starts over.
					this.mixer?.restart(message.start.tag);
					// The same for a source that already sends in Opus mode: the bridge's chunk numbering starts again
					// (forwardOpus). PCM mode sends the relay's own counter, which no `start` touches.
					const restarted = this.opus ? this.sources.get(message.start.tag) : undefined;
					if (restarted !== undefined) {
						restarted.chunkRestarted = true;
					}
				}
				break;
			}
			case 'media':
				this.handleBridgeMedia(message);
				break;
			case 'info':
				this.runtime.logger.info(`Received info from bridge on /agent: ${JSON.stringify(message)}`);
				break;
			default:
				break;
		}
	}

	private handleSources(requests: unknown): void {
		const requestList: string[] = Array.isArray(requests) ? requests.filter((s): s is string => typeof s === 'string') : [];
		// A sources update carries new exports (consent changes); jicofo never empties requests without expiring
		// the connect, so an empty list is a malformed update, not a request to drop the agent's tag.
		if (requestList.length === 0) {
			this.runtime.logger.warn('agent: sources event with no requests; keeping previous agent tag');
			return;
		}
		if (requestList.length > 1) {
			this.runtime.logger.warn(`agent: ${requestList.length} requested sources, using the first (${requestList[0]})`);
		}
		if (this.agentTag !== undefined && this.agentTag !== requestList[0]) {
			this.runtime.logger.warn(`agent: requested source changed from ${this.agentTag} to ${requestList[0]}`);
		}
		this.agentTag = requestList[0];
	}

	/**
	 * The bridge's speaker order: the exported sources, the dominant speaker first. Passed on to the customer as a
	 * hint in every fan-in, and the selector for the `dominant` one.
	 */
	private handleSpeakers(message: any): void {
		const speakers: string[] = Array.isArray(message.speakers)
			? message.speakers.filter((s: unknown): s is string => typeof s === 'string' && s !== this.agentTag)
			: [];
		const silence = message.silence === true;
		if (this.fanIn === 'dominant' && speakers[0] !== this.speakers?.[0]) {
			this.runtime.logger.info(`agent: dominant speaker is now ${speakers[0] ?? 'nobody'}`);
		}
		this.speakers = speakers;
		this.speakersSilence = silence;
		this.sendSpeakers();
	}

	/** The speaker order as last heard from the bridge, with the tags in the mix when mixing. */
	private sendSpeakers(): void {
		this.sendToEndpoint({
			event: 'speakers',
			speakers: this.speakers ?? [],
			silence: this.speakersSilence,
			...(this.mixer ? { mixed: this.mixed } : {}),
		});
	}

	/** The sources in a talk in the mix changed: tell the customer, and the log (at most every [MIX_LOG_INTERVAL_MS]). */
	private handleMixedChange(tags: string[]): void {
		this.mixed = tags;
		this.sendSpeakers();
		const now = Date.now();
		if (now - this.mixLoggedAt < MIX_LOG_INTERVAL_MS) {
			this.mixChangesSkipped++;
			return;
		}
		const skipped = this.mixChangesSkipped > 0 ? ` (${this.mixChangesSkipped} changes not logged)` : '';
		this.runtime.logger.info(`agent: mix holds ${tags.length > 0 ? tags.join(', ') : 'nobody'}${skipped}`);
		this.mixLoggedAt = now;
		this.mixChangesSkipped = 0;
	}

	/** One mixed frame from the mixer: announce the stream before its first frame, then send it on the mix tag. */
	private sendMixFrame(pcm: Uint8Array, timestamp: number): void {
		if (this.isClosed) {
			return;
		}
		if (!this.mixStartSent) {
			this.mixStartSent = true;
			this.sendToEndpoint({
				event: 'start',
				start: {
					tag: AGENT_MIX_TAG,
					mediaFormat: { ...this.mediaFormat },
					...(this.options.customParameters !== undefined ? { customParameters: this.options.customParameters } : {}),
				},
			});
		}
		this.sendToEndpoint({
			event: 'media',
			media: { tag: AGENT_MIX_TAG, chunk: this.mixChunk++, timestamp, payload: bytesToBase64(pcm) },
		});
	}

	/** Whether this source's audio goes to the agent under the fan-in policy. */
	private fansIn(tag: string): boolean {
		// `mix` passes here like `per-source`; handleBridgeMedia then hands the packet to the mixer.
		if (this.fanIn !== 'dominant') {
			return true;
		}
		if (this.speakers === undefined) {
			// A bridge from before speaker orders: every exported source, as per-source would.
			if (!this.warnedNoSpeakers) {
				this.warnedNoSpeakers = true;
				this.runtime.logger.warn('agent: dominant fan-in but the bridge sends no speaker order; forwarding every source');
			}
			return true;
		}
		return tag === this.speakers[0];
	}

	private handleBridgeMedia(message: any): void {
		const tag = message.media?.tag;
		const payload = message.media?.payload;
		if (typeof tag !== 'string' || tag.length === 0 || typeof payload !== 'string') {
			return;
		}
		// Don't feed the agent its own (or another agent's) audio back. The bridge already excludes
		// synthetic sources from exports; this is a local safety net.
		if (tag === this.agentTag || !this.fansIn(tag)) {
			return;
		}
		if (this.opus) {
			this.forwardOpus(tag, message.media);
			return;
		}

		let opusFrame: Uint8Array;
		try {
			opusFrame = base64ToBytes(payload);
		} catch {
			return;
		}
		if (this.mixer) {
			// The mix decodes and places the packet itself; nothing goes out on the source's own tag.
			const { chunk, timestamp, audioLevel } = message.media;
			this.mixer.push(tag, {
				frame: opusFrame,
				chunk: wireInteger(chunk),
				timestamp: wireInteger(timestamp),
				audioLevel: wireInteger(audioLevel),
			});
			return;
		}

		const state = this.ensureSource(tag);
		const timestamp = wireInteger(message.media?.timestamp);
		if (timestamp !== undefined) {
			state.lastTimestamp = timestamp;
		}

		if (state.decoderStatus === 'ready' && state.decoder) {
			this.decodeAndForward(tag, state, opusFrame);
		} else if (state.decoderStatus === 'pending') {
			if (state.pendingFrames.length < MAX_PENDING_OPUS_FRAMES) {
				state.pendingFrames.push(opusFrame);
			} else if (!state.warnedPendingFull) {
				state.warnedPendingFull = true;
				this.runtime.logger.warn(`agent: dropping media for tag ${tag} while its decoder initialises (${MAX_PENDING_OPUS_FRAMES} frames queued)`);
				this.runtime.writeMetric({ name: 'agent_media_dropped', worker: 'opus-transcriber-proxy', errorType: 'decoder_pending' });
			}
		} else if (!state.warnedDroppingFailed) {
			// The customer got a `stop` for the tag when its decoder failed; say once that its media goes nowhere.
			state.warnedDroppingFailed = true;
			this.runtime.logger.warn(`agent: dropping media for tag ${tag}: its decoder failed to initialise`);
		}
	}

	private ensureSource(tag: string): SourceState {
		let state = this.sources.get(tag);
		if (state !== undefined) {
			return state;
		}
		state = { decoderStatus: 'pending', pendingFrames: [], chunk: 0, lastTimestamp: 0, chunkOffset: 0, chunkOrder: new ChunkOrder() };
		this.sources.set(tag, state);

		// Announce the stream to the customer before its first media.
		this.sendToEndpoint({
			event: 'start',
			start: {
				tag,
				mediaFormat: { ...this.mediaFormat },
				...(this.options.customParameters !== undefined ? { customParameters: this.options.customParameters } : {}),
			},
		});
		if (this.opus) {
			return state;
		}

		const decoder = this.runtime.createOpusDecoder({ sampleRate: AGENT_PCM_SAMPLE_RATE, channels: 1 });
		state.decoder = decoder;
		decoder.ready
			.then(() => {
				if (this.isClosed) {
					// free() before ready is a no-op, so close() could not release it.
					decoder.free();
					return;
				}
				state.decoderStatus = 'ready';
				const queued = state.pendingFrames;
				state.pendingFrames = [];
				for (const frame of queued) {
					this.decodeAndForward(tag, state, frame);
				}
			})
			.catch((error: unknown) => {
				state.decoderStatus = 'failed';
				state.pendingFrames = [];
				this.runtime.logger.error(`agent: failed to initialise decoder for tag ${tag}:`, error);
				this.runtime.writeMetric({ name: 'agent_decoder_failure', worker: 'opus-transcriber-proxy' });
				// The customer was told the stream starts; tell it the stream is over rather than go silent.
				if (!this.isClosed) {
					this.sendToEndpoint({ event: 'stop', stop: { tag } });
				}
			});
		return state;
	}

	/**
	 * Opus mode: the participant's packet goes out as exported, keeping the bridge's numbering: a gap shows a lost
	 * packet, and a packet that arrives late has a chunk below the highest one sent. The bridge's numbering starts
	 * again with a `start` event for the source and can then begin far below the old numbers
	 * (docs/claude/protocol.md). The customer is told that the numbering does not start again, so from there on an
	 * offset continues it right after the highest chunk sent. The same is done when the numbering starts again with
	 * no `start` before it (see ChunkOrder), so that a missed event does not reach the customer either.
	 */
	private forwardOpus(tag: string, media: { chunk?: unknown; timestamp?: unknown; payload: string }): void {
		// The bridge writes both as decimal strings; the customer gets numbers (AGENT_PROTOCOL.md).
		const bridgeChunk = wireInteger(media.chunk);
		const timestamp = wireInteger(media.timestamp);
		if (bridgeChunk === undefined || timestamp === undefined) {
			return;
		}
		const state = this.ensureSource(tag);
		let restarted = false;
		if (state.chunkRestarted) {
			state.chunkRestarted = false;
			state.chunkOrder.reset();
			restarted = true;
		}
		const step = state.chunkOrder.next(bridgeChunk);
		if (step !== 'old' && step.restarted) {
			restarted = true;
			if (!state.warnedChunkRestart) {
				state.warnedChunkRestart = true;
				this.runtime.logger.warn(`agent: the chunk numbering started again for tag ${tag} without a start event`);
			}
		}
		if (restarted && state.lastSentChunk !== undefined) {
			state.chunkOffset = state.lastSentChunk + 1 - bridgeChunk;
		}
		const chunk = bridgeChunk + state.chunkOffset;
		state.lastSentChunk = Math.max(state.lastSentChunk ?? chunk, chunk);
		this.sendToEndpoint({ event: 'media', media: { tag, chunk, timestamp, payload: media.payload } });
	}

	private decodeAndForward(tag: string, state: SourceState, opusFrame: Uint8Array): void {
		if (!state.decoder) {
			return;
		}
		try {
			const decoded = state.decoder.decodeFrame(opusFrame);
			if (decoded.errors.length > 0 || decoded.audioData.length === 0) {
				return;
			}
			this.sendToEndpoint({
				event: 'media',
				media: {
					tag,
					chunk: state.chunk++,
					timestamp: state.lastTimestamp,
					payload: bytesToBase64(decoded.audioData),
				},
			});
		} catch (error) {
			this.runtime.logger.error(`agent: failed to decode media for tag ${tag}:`, error);
		}
	}

	// -------------------------------------------------------------- customer leg

	private connectEndpoint(): void {
		if (this.isClosed) {
			return;
		}
		try {
			const endpointWs = this.options.createEndpointWebSocket(this.options.endpointUrl);
			this.endpointWs = endpointWs;

			endpointWs.addEventListener('open', () => {
				this.runtime.logger.info(`agent: connected to endpoint ${endpointHost(this.options.endpointUrl)}`);
				this.endpointStatus = 'connected';
				const queued = this.pendingEndpointMessages;
				this.pendingEndpointMessages = [];
				for (const message of queued) {
					endpointWs.send(message.serialized);
				}
				this.emit('lifecycle', { state: 'active' });
				this.openChat();
			});
			endpointWs.addEventListener('message', (event) => this.handleEndpointMessage(event.data));
			endpointWs.addEventListener('error', (event) => {
				const message = (event as { message?: string }).message ?? 'WebSocket error';
				// `ws` reports a handshake that our own close aborted as an error: not a failed dial, nor a loss.
				if (this.isClosed) {
					this.runtime.logger.debug(`agent: endpoint WebSocket error after close: ${message}`);
					return;
				}
				this.runtime.logger.error(`agent: endpoint WebSocket error: ${message}`);
				if (this.endpointStatus === 'pending') {
					this.failDial(message);
					return;
				}
				this.endpointStatus = 'failed';
				this.emit('error', message);
				// Mid-session loss: a normal close lets the bridge redial (session retry).
				this.close();
			});
			endpointWs.addEventListener('close', (event) => {
				if (this.endpointStatus === 'pending') {
					this.failDial('endpoint closed before the handshake completed');
					return;
				}
				// The bridge leg then closes with no reason and the bridge redials: this line is the only record of why.
				if (!this.isClosed) {
					this.runtime.logger.warn(`agent: endpoint WebSocket closed: ${describeClose(event)}`);
				}
				if (this.endpointStatus !== 'failed') {
					this.endpointStatus = 'closed';
				}
				this.close();
			});

			this.sendToEndpoint({
				event: 'info',
				protocol: AGENT_PROTOCOL,
				version: AGENT_PROTOCOL_VERSION,
				application: 'opus-transcriber-proxy',
				mediaFormat: { ...this.mediaFormat },
				fanIn: this.fanIn,
				...(this.mixConfig ? { mix: { ...this.mixConfig.config } } : {}),
				...(this.options.chat ? { chat: true } : {}),
				sessionId: this.sessionId,
				...(this.options.agentId !== undefined ? { agentId: this.options.agentId } : {}),
				...(this.options.conference !== undefined ? { conference: this.options.conference } : {}),
				...(this.options.meetingId !== undefined ? { meetingId: this.options.meetingId } : {}),
				...(this.options.customParameters !== undefined ? { customParameters: this.options.customParameters } : {}),
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.runtime.logger.error(`agent: failed to open endpoint WebSocket: ${message}`);
			this.failDial(message);
		}
	}

	/** The customer endpoint could not be reached: terminal for this leg, so the bridge does not redial into the same failure. */
	private failDial(message: string): void {
		// A session that closed itself (the bridge left, a shutdown) has no dial left to fail.
		if (this.isClosed || this.endpointStatus === 'failed') {
			return;
		}
		this.endpointStatus = 'failed';
		const reason = dialFailureReason(message);
		this.emit('error', message);
		// Close the bridge leg before reporting: the report makes jicofo drop the connect within milliseconds, and the
		// bridge should see our terminal code rather than its own close racing it.
		this.close(CLOSE_CODE_ENDPOINT_UNREACHABLE, reason);
		this.reportTerminal('failed', reason, 'endpoint_unavailable');
	}

	/** Emits the session's terminal lifecycle state, once: an `end` after a failure, or a second `end`, changes nothing. */
	private reportTerminal(state: 'failed' | 'ended', reason: string, code?: AgentFailureCode): void {
		if (this.terminalReported) {
			return;
		}
		this.terminalReported = true;
		this.emit('lifecycle', { state, reason, ...(code ? { code } : {}) });
	}

	private sendToEndpoint(message: Record<string, unknown>): void {
		const serialized = JSON.stringify({ ...message, sequenceNumber: this.endpointSequenceNumber++ });
		if (this.endpointStatus === 'connected' && this.endpointWs) {
			try {
				this.endpointWs.send(serialized);
			} catch (error) {
				this.runtime.logger.error('agent: failed to send to endpoint:', error);
			}
		} else if (this.endpointStatus === 'pending') {
			this.queueEndpointMessage(String(message.event), serialized);
		}
	}

	/**
	 * Queues a message until the customer socket opens. The queue is shared by every source, so when it is full a
	 * control message (`start`, `speakers`, ...) evicts the oldest queued media rather than being dropped: media the
	 * customer never gets is a gap, a `start` it never gets is a tag it was never told about. Only the latest
	 * `speakers` matters, and it fires on every speaker change, so it replaces a queued one to keep the queue bounded.
	 */
	private queueEndpointMessage(event: string, serialized: string): void {
		const control = event !== 'media';
		if (event === 'speakers') {
			// Appended rather than replaced in place, so sequence numbers still rise in send order.
			this.pendingEndpointMessages = this.pendingEndpointMessages.filter((m) => m.event !== 'speakers');
		}
		if (this.pendingEndpointMessages.length >= MAX_PENDING_ENDPOINT_MESSAGES) {
			const oldestMedia = control ? this.pendingEndpointMessages.findIndex((m) => m.event === 'media') : -1;
			if (oldestMedia >= 0) {
				this.pendingEndpointMessages.splice(oldestMedia, 1);
			} else if (!control) {
				if (!this.warnedPendingEndpointFull) {
					this.warnedPendingEndpointFull = true;
					this.runtime.logger.warn(`agent: dropping media while the endpoint connects (${MAX_PENDING_ENDPOINT_MESSAGES} messages queued)`);
				}
				this.runtime.writeMetric({ name: 'agent_media_dropped', worker: 'opus-transcriber-proxy', errorType: 'endpoint_pending' });
				return;
			}
		}
		this.pendingEndpointMessages.push({ event, serialized });
	}

	private handleEndpointMessage(data: unknown): void {
		if (this.isClosed) {
			// `ws` still delivers messages while closing; nothing said now may change what was reported.
			return;
		}
		let message: any;
		try {
			message = JSON.parse(data as string);
		} catch {
			return;
		}
		if (!message || typeof message !== 'object') {
			return;
		}

		switch (message.event) {
			case 'media':
				this.handleAgentMedia(message);
				break;
			case 'clear': {
				const dropped = this.pacer.clear();
				this.dropSinceVoice = true;
				this.runtime.logger.info(`agent: clear (barge-in), dropped ${dropped} queued frames`);
				break;
			}
			case 'mark':
				if (typeof message.mark?.name === 'string') {
					this.pacer.mark(message.mark.name);
				}
				break;
			case 'ping': {
				const pong: { event: string; id?: number } = { event: 'pong' };
				if (typeof message.id === 'number') {
					pong.id = message.id;
				}
				this.sendToEndpoint(pong);
				break;
			}
			case 'chat':
				this.handleAgentChat(message.chat);
				break;
			case 'end':
				this.runtime.logger.info('agent: end (agent-initiated teardown)');
				this.close(CLOSE_CODE_AGENT_ENDED, 'agent ended');
				if (this.chatPostsWaiting > 0) {
					// What the agent wrote before it left goes first: the meeting takes nothing from an agent that ended.
					// Not for long: a meeting that is slow to answer must still learn that the agent is gone.
					const timer = setTimeout(() => this.reportTerminal('ended', 'agent ended'), CHAT_END_WAIT_MS);
					unrefTimer(timer);
					const report = () => {
						clearTimeout(timer);
						this.reportTerminal('ended', 'agent ended');
					};
					void this.chatPosts.then(report, report);
				} else {
					this.reportTerminal('ended', 'agent ended');
				}
				break;
			case 'pong':
			case 'info':
				break;
			default:
				break;
		}
	}

	// --------------------------------------------------------------------- chat

	private openChat(): void {
		const chat = this.options.chat;
		if (!chat || this.isClosed) {
			return;
		}
		try {
			this.chatHandle = chat.open((message) => this.deliverChat(message));
		} catch (error) {
			// What was thrown may quote a message: only its name is logged.
			this.runtime.logger.error(`agent: the room's chat could not be opened: ${error instanceof Error ? error.name : typeof error}`);
		}
	}

	private deliverChat(message: AgentChatMessage): void {
		if (this.isClosed) {
			return;
		}
		const { id, text, from, mentionsAgent, timestamp } = message;
		this.sendToEndpoint({
			event: 'chat',
			chat: {
				...(id !== undefined ? { id } : {}),
				text,
				from: { id: from.id, ...(from.displayName !== undefined ? { displayName: from.displayName } : {}) },
				mentionsAgent,
				timestamp,
			},
		});
		this.emit('chatEvent', 'delivered');
	}

	/** A message the agent wrote for the room's chat. Its text never reaches the log: a line carries a length, a status or a count. */
	private handleAgentChat(chat: unknown): void {
		const options = this.options.chat;
		if (!options) {
			if (!this.saidChatOff) {
				this.saidChatOff = true;
				this.runtime.logger.info('agent: chat is not on for this agent; dropping what it writes (said once)');
			}
			this.emit('chatEvent', 'dropped_off');
			return;
		}
		const { text, inReplyTo } = (chat !== null && typeof chat === 'object' ? chat : {}) as { text?: unknown; inReplyTo?: unknown };
		const invalid = invalidChat(text, inReplyTo, options.maxTextBytes ?? DEFAULT_CHAT_MAX_TEXT_BYTES);
		if (invalid !== undefined) {
			// An agent can send as many of these as it likes: one line a session, the rest at debug.
			this.runtime.logger[this.saidChatInvalid ? 'debug' : 'info'](`agent: dropped a chat message: ${invalid}`);
			this.saidChatInvalid = true;
			this.emit('chatEvent', 'dropped_invalid');
			return;
		}
		const now = Date.now();
		if (now - this.chatWindowStart >= CHAT_RATE_WINDOW_MS) {
			this.chatWindowStart = now;
			this.chatWindowPosts = 0;
			this.warnedChatRate = false;
		}
		const maxPosts = options.maxPostsPerMinute ?? DEFAULT_CHAT_MAX_POSTS_PER_MINUTE;
		if (this.chatWindowPosts >= maxPosts) {
			if (!this.warnedChatRate) {
				this.warnedChatRate = true;
				this.runtime.logger.warn(`agent: more than ${maxPosts} chat messages in a minute; dropping the rest of this minute's`);
			}
			this.emit('chatEvent', 'dropped_rate_limited');
			return;
		}
		if (this.chatPostsWaiting >= MAX_CHAT_POSTS_WAITING) {
			if (!this.warnedChatBacklog) {
				this.warnedChatBacklog = true;
				this.runtime.logger.warn(`agent: ${MAX_CHAT_POSTS_WAITING} chat messages wait for the meeting; dropping what comes on top (said once)`);
			}
			this.emit('chatEvent', 'dropped_backlog');
			return;
		}
		this.chatWindowPosts++;
		this.chatPostsWaiting++;
		const post = () => this.postChat(options, text as string, typeof inReplyTo === 'string' ? inReplyTo : undefined);
		// On both paths, so that one post that failed in an unforeseen way does not stop those behind it.
		this.chatPosts = this.chatPosts.then(post, post);
	}

	/** Writes one message to the room and counts the meeting's answer. After the session closed the answer is only counted. */
	private async postChat(options: AgentChatOptions, text: string, inReplyTo?: string): Promise<void> {
		let result: ChatPostResult;
		try {
			result = await options.post(text, inReplyTo);
		} catch (error) {
			// What was thrown may quote the text: only its name is kept.
			result = { status: 'failed', reason: error instanceof Error ? error.name : 'the post was rejected' };
		}
		this.chatPostsWaiting--;
		if (result.status === 'posted') {
			this.emit('chatEvent', 'posted');
		} else if (result.status === 'refused') {
			if (!this.isClosed) {
				this.runtime.logger.info(`agent: the meeting did not take a chat message: HTTP ${result.httpStatus}`);
			}
			this.emit('chatEvent', 'dropped_refused');
		} else {
			if (!this.isClosed) {
				this.runtime.logger.warn(`agent: a chat message did not reach the meeting: ${result.reason}`);
			}
			this.emit('chatEvent', 'dropped_failed');
		}
	}

	// -------------------------------------------------------------- return path

	private initializeEncoder(): void {
		try {
			this.encoder = this.runtime.createOpusEncoder({
				sampleRate: AGENT_PCM_SAMPLE_RATE,
				channels: 1,
				application: 'voip',
				bitrate: 64000,
				complexity: 5,
				// DTX lets libopus's VAD flag silence frames; they are dropped and bracket the talks.
				dtx: true,
			});
			const encoder = this.encoder;
			encoder.ready
				.then(() => {
					if (this.isClosed) {
						encoder.free();
						return;
					}
					this.encoderStatus = 'ready';
					if (this.pendingReturnPcm.length > 0) {
						const queued = this.pendingReturnPcm;
						this.pendingReturnPcm = new Uint8Array(0);
						this.encodeReturnPcm(queued);
					}
				})
				.catch((error: unknown) => {
					this.encoderStatus = 'failed';
					this.runtime.logger.error('agent: failed to initialise encoder:', error);
					this.emit('error', 'Opus encoder initialisation failed');
					this.close();
				});
		} catch (error) {
			this.encoderStatus = 'failed';
			this.runtime.logger.error('agent: failed to create encoder:', error);
			this.emit('error', 'Opus encoder creation failed');
			this.close();
		}
	}

	private handleAgentMedia(message: any): void {
		const payload = message.media?.payload;
		if (typeof payload !== 'string' || payload.length === 0) {
			return;
		}
		if (this.agentTag === undefined) {
			// No `sources` from the bridge yet: the synthetic source isn't known, so audio can't be
			// attributed. Drop (the bridge sends `sources` immediately on connect).
			return;
		}

		let pcm: Uint8Array;
		try {
			pcm = base64ToBytes(payload);
		} catch {
			return;
		}
		if (this.opus) {
			this.relayAgentOpus(pcm);
			return;
		}

		if (this.encoderStatus === 'ready') {
			this.encodeReturnPcm(pcm);
		} else if (this.encoderStatus === 'pending') {
			if (this.pendingReturnPcm.length + pcm.length <= MAX_PENDING_PCM_BYTES) {
				const merged = new Uint8Array(this.pendingReturnPcm.length + pcm.length);
				merged.set(this.pendingReturnPcm);
				merged.set(pcm, this.pendingReturnPcm.length);
				this.pendingReturnPcm = merged;
			} else {
				this.dropSinceVoice = true;
				if (this.warnedReturnPcmFull) {
					return;
				}
				this.warnedReturnPcmFull = true;
				this.runtime.logger.warn(`agent: dropping agent audio while the encoder initialises (${MAX_PENDING_PCM_BYTES} bytes queued)`);
				this.runtime.writeMetric({ name: 'agent_media_dropped', worker: 'opus-transcriber-proxy', errorType: 'encoder_pending' });
			}
		}
	}

	private encodeReturnPcm(pcm: Uint8Array): void {
		if (!this.encoder) {
			return;
		}
		try {
			const frames = this.encoder.encodeFrame(pcm);
			for (const frame of frames) {
				// DTX frame: silence, not voice. Don't queue it — the pacer gap plus the RtpTimestamper's
				// gap insertion produce true silence downstream, and the talk timer ends the talk.
				if (frame.inDtx) {
					this.dropSinceVoice = true;
				} else {
					this.pushAgentFrame(frame.data, frame.audioLevel);
				}
			}
		} catch (error) {
			this.dropSinceVoice = true; // this audio is lost: what follows does not continue what preceded it
			this.runtime.logger.error('agent: failed to encode return audio:', error);
		}
	}

	private initializeLevelDecoder(): void {
		try {
			const decoder = this.runtime.createOpusDecoder({ sampleRate: AGENT_PCM_SAMPLE_RATE, channels: 1 });
			this.levelDecoder = decoder;
			decoder.ready
				.then(() => {
					if (this.isClosed) {
						decoder.free();
						return;
					}
					this.levelDecoderReady = true;
				})
				.catch((error: unknown) => {
					// Audio still flows, just without a level or a validity check.
					this.runtime.logger.warn(`agent: failed to initialise the level decoder: ${String(error)}`);
				});
		} catch (error) {
			this.runtime.logger.warn(`agent: failed to create the level decoder: ${String(error)}`);
		}
	}

	/**
	 * Opus mode: one 20 ms packet per agent `media`, paced and returned unchanged. DTX packets and packets that
	 * decode to silence are dropped (ending the talk); a packet that breaks the contract ends the session.
	 */
	private relayAgentOpus(packet: Uint8Array): void {
		if (packet.length <= MAX_OPUS_DTX_PACKET_BYTES) {
			this.dropSinceVoice = true;
			return;
		}
		if (opusPacketDurationMs(packet) !== FRAME_DURATION_MS || packet.length > MAX_OPUS_PACKET_BYTES) {
			this.failAgent(`agent audio must be ${FRAME_DURATION_MS} ms Opus packets of at most ${MAX_OPUS_PACKET_BYTES} bytes`);
			return;
		}
		const level = this.measureAgentPacket(packet);
		if (level === 'invalid') {
			this.failAgent('agent sent an Opus packet that does not decode');
			return;
		}
		if (level !== undefined && level >= OPUS_SILENCE_LEVEL) {
			this.dropSinceVoice = true;
			return;
		}
		this.pushAgentFrame(packet, level);
	}

	/** The packet's RFC 6464 level, 'invalid' when it does not decode, or undefined before the decoder is ready. */
	private measureAgentPacket(packet: Uint8Array): number | 'invalid' | undefined {
		if (!this.levelDecoderReady || !this.levelDecoder) {
			return undefined;
		}
		try {
			const decoded = this.levelDecoder.decodeFrame(packet);
			return decoded.errors.length === 0 && decoded.audioData.length > 0 ? computeAudioLevel(decoded.audioData) : 'invalid';
		} catch {
			return 'invalid';
		}
	}

	/** Queues a frame for pacing, dropping it when the agent has sent far more than real time. */
	private pushAgentFrame(payload: Uint8Array, audioLevel?: number): void {
		if (this.pacer.queuedFrames >= MAX_QUEUED_AGENT_FRAMES) {
			if (!this.warnedPacerFull) {
				this.warnedPacerFull = true;
				this.runtime.logger.warn(`agent: more than ${MAX_QUEUED_AGENT_FRAMES} frames queued; dropping agent audio`);
			}
			this.dropSinceVoice = true;
			return;
		}
		this.pacer.push({ payload, audioLevel, continuesSpeech: !this.dropSinceVoice });
		this.dropSinceVoice = false;
	}

	/** The agent broke the media contract: tell it why and end the session; a redial would only repeat it. */
	private failAgent(reason: string): void {
		if (this.isClosed) {
			return;
		}
		this.runtime.logger.warn(`agent: ${reason}`);
		this.endpointClose = { code: CLOSE_CODE_POLICY_VIOLATION, reason: closeReason(reason) };
		this.endpointStatus = 'failed';
		this.close(CLOSE_CODE_ENDPOINT_UNREACHABLE, closeReason(reason));
		this.reportTerminal('failed', reason, 'protocol_violation');
	}

	/** Called by the pacer as each frame becomes due: stamp RTP timing and emit toward the bridge. */
	private sendAgentFrame(payload: Uint8Array, continuesSpeech: boolean, audioLevel?: number): void {
		const tag = this.agentTag;
		if (tag === undefined) {
			// Frames already queued behind this one were marked at their push, so the release notes the drop too.
			this.dropSinceVoice = true;
			this.droppedAtRelease = true;
			return;
		}
		const continues = continuesSpeech && !this.droppedAtRelease;
		this.droppedAtRelease = false;
		const { timestamp, sequenceNumber: rtpSequenceNumber, bufferAheadMs, lateMs } = this.rtpTimestamper.nextFrameTimestamp(continues);
		if (lateMs > 0) {
			this.lateFrames++;
			this.lateFramesMs += lateMs;
		}

		if (!this.talkActive) {
			this.talkActive = true;
			this.talkStartTimestamp = timestamp;
			this.talkBytes = 0;
			this.emit('talkStart', { tag, timestamp, sequenceNumber: this.envelopeSequenceNumber++ });
		}
		this.lastFrameTimestamp = timestamp;
		this.talkBytes += payload.length;
		this.armTalkSilenceTimer(bufferAheadMs);

		this.emit('audioFrame', {
			tag,
			chunk: rtpSequenceNumber,
			timestamp,
			payload: bytesToBase64(payload),
			audioLevel,
			// Every queued frame passed a DTX check, so it is voice.
			vad: true,
			sequenceNumber: this.envelopeSequenceNumber++,
		});
	}

	private armTalkSilenceTimer(playoutAheadMs: number): void {
		if (this.talkSilenceTimeoutMs <= 0) {
			return;
		}
		if (this.talkTimeout !== undefined) {
			clearTimeout(this.talkTimeout);
		}
		this.talkTimeout = setTimeout(() => {
			this.talkTimeout = undefined;
			this.endTalk();
		}, playoutAheadMs + this.talkSilenceTimeoutMs);
	}

	private endTalk(): void {
		if (!this.talkActive) {
			return;
		}
		this.talkActive = false;
		// The stop tells the bridge the agent went silent here: a frame after it starts a new run after a gap.
		this.dropSinceVoice = true;
		const tag = this.agentTag;
		if (tag === undefined) {
			return;
		}
		const stopTimestamp = this.lastFrameTimestamp + SAMPLES_PER_FRAME;
		const durationMs = Math.round(((stopTimestamp - this.talkStartTimestamp) * 1000) / RTP_CLOCK_RATE);
		this.emit('talkStop', {
			tag,
			timestamp: stopTimestamp,
			mediaInfo: { bytesSent: this.talkBytes, duration: durationMs },
			sequenceNumber: this.envelopeSequenceNumber++,
		});
	}
}

/** Why a chat message from the agent cannot be written to the room, or undefined when it can. Never quotes it. */
function invalidChat(text: unknown, inReplyTo: unknown, maxTextBytes: number): string | undefined {
	if (typeof text !== 'string') {
		return 'no text';
	}
	if (text.trim() === '') {
		return 'the text is empty';
	}
	const bytes = utf8.encode(text).length;
	if (bytes > maxTextBytes) {
		return `the text is ${bytes} bytes, more than ${maxTextBytes}`;
	}
	// A null is taken as no answer: some serialisers write one for a field that is not set.
	if (inReplyTo === undefined || inReplyTo === null) {
		return undefined;
	}
	if (
		typeof inReplyTo !== 'string' ||
		inReplyTo === '' ||
		utf8.encode(inReplyTo).length > MAX_CHAT_MESSAGE_ID_BYTES ||
		/[\u0000-\u001f\u007f]/.test(inReplyTo)
	) {
		return 'inReplyTo is not a message id';
	}
	return undefined;
}
