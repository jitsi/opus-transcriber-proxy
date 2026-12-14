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

// Runtime-injection boundary for the translation core (TranslatorProxy / TranslatorConnection).
//
// The core is runtime-agnostic: it never imports config, the logger, metrics, the `ws` package, or
// the Opus codec modules directly. Instead it receives a TranslationRuntime, letting it run both in
// the Node container (see ../translate/nodeRuntime.ts) and, later, in a Cloudflare Worker/Durable
// Object (which has no filesystem, no `ws`, and creates outbound WebSockets via fetch-upgrade).

import type { IOpusDecoder, OpusDecoderOptions } from '../OpusDecoder/opusTypes';
import type { IOpusEncoder, OpusEncoderConfig } from '../OpusEncoder/opusEncoderTypes';
import type { TranslationProviderId } from './provider';

/** Minimal logger surface used by the translation core (a subset of the Winston logger's API). */
export interface Logger {
	debug(message: string): void;
	info(message: string): void;
	warn(message: string): void;
	error(message: string, error?: unknown): void;
}

/**
 * The subset of the WebSocket API the core uses, common to the Node `ws` socket, the Node global
 * WebSocket, and the Cloudflare Worker WebSocket. Both the inbound (bridge) socket and the outbound
 * (OpenAI) socket are consumed through this shape.
 */
export interface IWebSocket {
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: 'open', listener: (event: unknown) => void): void;
	addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
	addEventListener(type: 'error', listener: (event: { message?: string }) => void): void;
	addEventListener(type: 'close', listener: (event: { code?: number; reason?: string; wasClean?: boolean }) => void): void;
	readonly readyState?: number;
}

/** Options for opening the outbound WebSocket to a provider's realtime endpoint. */
export interface OutboundWebSocketOptions {
	/** Required subprotocols (e.g. `realtime`), NOT including any auth. */
	protocols?: string[];
	/**
	 * Bearer token for auth. Each runtime applies it the way its transport allows — Node via the
	 * `<authSubprotocolPrefix><token>` subprotocol (the global WebSocket can't set headers), a Worker
	 * via the `Authorization: Bearer` header on its fetch-upgrade. Only one form is sent, never both
	 * (OpenAI rejects receiving both).
	 */
	bearerToken?: string;
	/**
	 * Prefix of the auth subprotocol for runtimes that cannot set headers: `openai-insecure-api-key.`
	 * (the default) or `xai-insecure-api-key.`.
	 */
	authSubprotocolPrefix?: string;
	/**
	 * An API key that is not a bearer token (Gemini): sent in the `header` header by both runtimes. Set,
	 * the bearer forms are not used.
	 */
	apiKey?: { header: string; value: string };
}

/** Effective translation configuration, resolved by each runtime from its own environment. */
export interface TranslationRuntimeConfig {
	/**
	 * The speech-to-speech provider a connection uses when its `provider` URL parameter names none
	 * (`TRANSLATION_PROVIDER`; default `openai`). See ./provider.ts.
	 */
	provider?: TranslationProviderId;
	/** OpenAI API key for the translations endpoint. */
	openaiApiKey: string;
	/** OpenAI speech-to-speech translation model. */
	translationModel: string;
	/** xAI API key for its realtime translations endpoint (`XAI_TRANSLATION_API_KEY` ?? `XAI_API_KEY`). Unset → `xai` unavailable. */
	xaiApiKey?: string;
	/** Override of the xAI realtime translations URL (`XAI_TRANSLATION_URL`). */
	xaiTranslationUrl?: string;
	/** Gemini API key for gemini-4-live-translate (`GEMINI_TRANSLATION_API_KEY` ?? `GEMINI_API_KEY`). Unset → `gemini` unavailable. */
	geminiApiKey?: string;
	/** Gemini live translation model (`GEMINI_TRANSLATION_MODEL`); unset → `gemini-4-live-translate`. */
	geminiTranslationModel?: string;
	/** Gemini prebuilt voice name (`GEMINI_TRANSLATION_VOICE`); unset → the model copies the speaker's voice. */
	geminiVoice?: string;
	/**
	 * Whether Gemini speaks speech that is already in the target language again
	 * (`GEMINI_TRANSLATION_ECHO_TARGET_LANGUAGE`); unset or false → it stays silent for such speech.
	 */
	geminiEchoTargetLanguage?: boolean;
	/** xAI TTS voice id (`XAI_TRANSLATION_VOICE`); unset → xAI's default voice. */
	xaiVoice?: string;
	/**
	 * xAI TTS voices to spread speakers over (`XAI_TRANSLATION_VOICES`, comma separated; see
	 * ./voices.ts). Set, each source speaks in the voice its id hashes to, and `xaiVoice` is used only
	 * once every voice of the list has been refused by xAI. Unset → every direction speaks in `xaiVoice`.
	 */
	xaiVoices?: readonly string[];
	/**
	 * Close a direction that has received no media for this long (ms), to be reopened on the
	 * participant's next frame (`TRANSLATION_IDLE_CLOSE_MS`). Unset → the provider's default (0 for
	 * OpenAI, XAI_DEFAULT_IDLE_CLOSE_MS for xAI, which bills idle wall-clock time,
	 * GEMINI_DEFAULT_IDLE_CLOSE_MS for Gemini, whose docs say it drops a session after 120 s without a
	 * client message); 0 disables.
	 */
	idleCloseMs?: number;
	/** Emit target-language transcripts (false → translated audio only). */
	emitTranscripts: boolean;
	/** Enable debug-only latency instrumentation. */
	debug: boolean;
	/**
	 * Endpoint for live-translation audio-duration usage reports. When unset, usage reporting is a
	 * no-op (the usage reporter warns once and drops), so dev/replay runs and deployments without a
	 * reporting endpoint cost nothing. Resolved by each runtime from its environment.
	 */
	translationUsageUrl?: string;
	/**
	 * Interval (ms) between periodic incremental usage reports for an open translation direction.
	 * Each TranslatorConnection reports the audio duration translated since its previous report;
	 * the deltas sum to the direction's total. Reporting incrementally (rather than once at close)
	 * survives an abrupt kill (e.g. a Cloudflare Worker hitting its CPU limit), which would
	 * otherwise lose the usage of any direction still open. Default 15000; <=0 disables the timer
	 * (only the final delta at close is reported). Resolved by each runtime from its environment.
	 */
	usageReportIntervalMs?: number;
	/**
	 * Silence timeout (ms) used to detect the end of a translated-audio "talk". The
	 * /v1/realtime/translations endpoint emits a boundary-less stream of output-audio deltas with no
	 * per-utterance done event, so a talk is considered ended when the output goes silent. Measured from the
	 * projected MEDIA playout end (a provider may deliver ahead of real time, so the consumer keeps playing
	 * after the last frame arrives): the talk ends this long after the buffered audio would finish playing, and
	 * the next delta starts a new talk. Default 350. Must exceed the RtpTimestamper gap threshold (100ms) so a
	 * new talk begins after a real silence gap. Resolved by each runtime from its environment.
	 *
	 * WARNING: <= 0 disables silence-based inference. Since /v1/realtime/translations emits no per-utterance
	 * boundary event, disabling it means a talk never ends until the connection closes (no per-utterance
	 * sending-change). Only disable when pointed at an endpoint that sends explicit done events.
	 */
	talkSilenceTimeoutMs?: number;
	/**
	 * How far ahead of real time (ms) translated audio may be released to the bridge. xAI delivers output
	 * far faster than real time — it hands over each translated phrase, often several seconds of audio,
	 * in one burst of a few hundred milliseconds — and a burst longer than a WebRTC client's jitter buffer
	 * (NetEQ: 200 packets, 4 s, by default) makes the client flush and lose part of the phrase while the
	 * transcript arrives complete. `TranslatorConnection` therefore queues the encoded voice frames in a
	 * `MediaPacer` and releases one per 20 ms, at most this far ahead of the playout clock. Unset: the
	 * connection goes by the stream. Audio up to `PACE_PASS_THROUGH_MS` ahead of real time is forwarded as
	 * it arrives (OpenAI's chunks, which a short lead smooths into audible breaks), and a stream that runs
	 * further ahead is paced at `DEFAULT_PACE_LEAD_MS` until it has stayed within `PACE_PASS_THROUGH_MS`
	 * of real time for `PACE_HOLD_MS`.
	 * `0` disables pacing (frames are forwarded as they arrive, the pre-pacer behaviour); a value from 1 to 19
	 * is raised to one frame (20 ms), since no frame could fit a smaller lead. The talk boundaries are
	 * unaffected either way, since they were already measured against the projected playout.
	 * Resolved by each runtime from its environment (`TRANSLATION_PACE_LEAD_MS`, `parseTranslationPaceLeadMs`).
	 */
	paceLeadMs?: number;
}

/** Per-connection metric batcher (Node aggregates + flushes to OTLP; a Worker may no-op). */
export interface MetricBatcher {
	increment(metric: Record<string, unknown>): void;
	flush(): void;
}

/** Everything the translation core needs from its host runtime. */
export interface TranslationRuntime {
	readonly logger: Logger;
	readonly config: TranslationRuntimeConfig;
	/** Record a one-off metric. May be a no-op (e.g. in a Worker without OTLP). */
	writeMetric(metric: Record<string, unknown>): void;
	/** Create a per-connection metric batcher. */
	createMetricBatcher(): MetricBatcher;
	/** Open the outbound WebSocket to the translation provider. */
	createOutboundWebSocket(url: string, options?: OutboundWebSocketOptions): IWebSocket;
	/** Create the Opus decoder for the selected backend. */
	createOpusDecoder(options: OpusDecoderOptions<24000>): IOpusDecoder<24000>;
	/** Create the Opus encoder for the selected backend. */
	createOpusEncoder(config: OpusEncoderConfig): IOpusEncoder;
	/**
	 * Build the server `info` message sent to the bridge on connect (build hash, runtime, deployment,
	 * and the translation provider this connection uses). Returns undefined to skip sending it. The
	 * Worker may augment/replace this.
	 */
	buildServerInfo(provider?: TranslationProviderId): Record<string, unknown> | undefined;
}
