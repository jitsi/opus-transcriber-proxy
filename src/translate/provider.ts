/*
 * Copyright @ 2026 - present 8x8, Inc.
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

// The speech-to-speech translation providers behind /translate. Worker-safe (no Node imports).
//
// What differs between providers is captured in a TranslationProviderSpec so TranslatorConnection carries
// one code path. The spec owns the wire protocol: the configuration message, the audio message, and the
// parsing of server messages into provider-neutral events (TranslationProviderEvent). TranslatorConnection
// acts only on those events.
//
// OpenAI and xAI speak the same "session.*" realtime protocol: the client sends `session.update`,
// `session.input_audio_buffer.append` (base64 PCM16 mono 24 kHz) and `session.close`; the server
// streams `session.output_audio.delta` (base64 PCM16 24 kHz) and `session.output_transcript.delta`.
// Gemini (gemini-4-live-translate) speaks the Gemini Live API protocol (./geminiProvider.ts).
//
// - OpenAI (/v1/realtime/translations, gpt-realtime-translate): the session is configured on socket
//   open and audio flows at once; the only session field accepted is the target language; there is no
//   transcript-done event (finals are the concatenated deltas, emitted at the talk-stop silence) and
//   the target language must be one of a fixed list; the output audio is one continuous stream in
//   chunks at about real time.
// - xAI (/v1/realtime/translations, grok-realtime-translation-fast): the server first sends
//   `session.created`, the client answers `session.update`, and audio may flow only after
//   `session.updated`; `session.output_transcript.updated` is a per-segment FINAL (its `text` equals
//   the concatenated deltas, measured); any BCP-47 tag is accepted; the session is closed by the
//   server after ~5 min without client frames and billed on wall-clock time, idle included, so an
//   idle direction is closed proactively (`defaultIdleCloseMs`) and reopened on the next frame; the
//   output audio is one burst per phrase, far ahead of real time.
// - Gemini (Live API BidiGenerateContent, gemini-4-live-translate): the client sends `setup` on open and
//   audio may flow after `setupComplete`; output audio is continuous at about real time; transcript
//   fragments come with no final; a refused setup is a close frame (1007, 1008), not a message; the key
//   goes in the `x-goog-api-key` header in both runtimes; a `goAway` before the 60-minute cap makes the
//   connection close at the next pause (no translated speech, the source quiet).
//
// How a provider delivers its output audio is deliberately not in the spec: the connection paces and
// stamps it by what the stream does (see `TranslationRuntimeConfig.paceLeadMs`), so a new provider needs
// no tuning here.

import type { TranslationRuntimeConfig } from './runtime';
import { isValidTargetLanguage } from '../textTranslate/TextTranslator';
import { isVoiceRefused } from './voices';
import {
	GEMINI_DEFAULT_IDLE_CLOSE_MS,
	GEMINI_DEFAULT_TRANSLATION_MODEL,
	GEMINI_TARGET_LANGUAGES,
	GEMINI_TRANSLATION_ENDPOINT,
	buildGeminiAudioMessage,
	buildGeminiSetup,
	geminiCloseFailure,
	geminiInactivityClose,
	geminiTargetLanguage,
	parseGeminiMessage,
} from './geminiProvider';

export type TranslationProviderId = 'openai' | 'xai' | 'gemini';

export const TRANSLATION_PROVIDERS: readonly TranslationProviderId[] = ['openai', 'xai', 'gemini'];

export function isTranslationProviderId(value: unknown): value is TranslationProviderId {
	return typeof value === 'string' && (TRANSLATION_PROVIDERS as readonly string[]).includes(value);
}

const OPENAI_TRANSLATIONS_ENDPOINT = 'wss://api.openai.com/v1/realtime/translations';
export const XAI_TRANSLATIONS_ENDPOINT = 'wss://api.x.ai/v1/realtime/translations';

/**
 * How long an xAI direction may go without a media frame before it is closed proactively (ms). xAI
 * bills the greater of audio duration and wall-clock session time, idle included, and itself drops a
 * session after ~5 min without client frames; a muted participant would otherwise cost money for
 * silence and then lose the direction at a time of xAI's choosing. The proxy reopens a closed
 * direction on the participant's next frame (TranslatorProxy), buffering the first frames while the
 * new session connects.
 */
export const XAI_DEFAULT_IDLE_CLOSE_MS = 120_000;

/**
 * A server message of any provider, in the terms TranslatorConnection acts on. A provider's
 * `parseMessage` turns one parsed JSON message into zero or more of these.
 */
export type TranslationProviderEvent =
	/** Send the session configuration now (xAI's `session.created`). `detail` is for the debug log. */
	| { kind: 'configure'; detail?: string }
	/** The session accepts audio (xAI's `session.updated`, Gemini's `setupComplete`). */
	| { kind: 'ready'; detail?: string }
	/** Translated audio: base64 PCM16 mono 24 kHz. */
	| { kind: 'audio'; pcm: string }
	/** An append-only fragment of the translated transcript. */
	| { kind: 'transcriptDelta'; text: string }
	/** A segment's whole translated transcript (xAI, with `serverTranscriptFinals`). */
	| { kind: 'transcriptFinal'; text: string; segment?: string }
	/** The server will end the session in `timeLeftMs` (Gemini's `goAway`); `timeLeftRaw` as sent, for the log. */
	| { kind: 'goAway'; timeLeftMs?: number; timeLeftRaw?: string }
	/**
	 * The provider reported a failure, and the direction closes. `frame` is for `describeErrorFrame`, `message` its
	 * error text; `errorType` names it in the `<provider>_api_error` metric (default `api_error`).
	 */
	| { kind: 'error'; frame: unknown; message: string; errorType?: string }
	/** Anything else; logged at debug with `label`. */
	| { kind: 'other'; label: string };

export interface TranslationProviderSpec {
	readonly id: TranslationProviderId;
	/** Display name for log lines. */
	readonly name: string;
	/** Full WebSocket URL to open, including any query parameters. */
	readonly url: string;
	readonly apiKey: string;
	/** Subprotocols to request, excluding the auth subprotocol the Node runtime adds. */
	readonly protocols: readonly string[];
	/**
	 * How the key is sent. `bearer`: as a bearer token, in the `Authorization` header (Worker) or in the
	 * `<subprotocolPrefix><api key>` subprotocol (Node) (OpenAI, xAI). `header`: in this header, in both
	 * runtimes (Gemini).
	 */
	readonly auth: { readonly kind: 'bearer'; readonly subprotocolPrefix: string } | { readonly kind: 'header'; readonly header: string };
	/**
	 * `open`: send the configuration on socket open and stream audio at once (OpenAI).
	 * `session`: send the configuration on a `configure` event (`session.created`), and stream audio
	 * after a `ready` event (`session.updated`) (xAI).
	 * `setup`: send the configuration on socket open, and stream audio after a `ready` event
	 * (`setupComplete`) (Gemini).
	 */
	readonly handshake: 'open' | 'session' | 'setup';
	/** Whether the provider sends a segment's final transcript (`transcriptFinal` events). */
	readonly serverTranscriptFinals: boolean;
	/** Idle-close default when `TranslationRuntimeConfig.idleCloseMs` is unset; 0 disables. */
	readonly defaultIdleCloseMs: number;
	/** Whether the session takes a TTS voice, so per-source voices (./voices.ts) apply. */
	readonly takesVoice: boolean;
	/**
	 * The session configuration message for a target language: `session.update` (OpenAI, xAI) or
	 * `setup` (Gemini). `voice` is the TTS voice this direction should speak in (see ./voices.ts);
	 * undefined → the configured voice, unless the provider has refused it, else no voice and the
	 * provider's default. Ignored by a provider whose session takes no per-source voice.
	 */
	buildConfigureMessage(targetLanguage: string, voice?: string): Record<string, unknown>;
	/** The message that appends one chunk of input audio (base64 PCM16 mono 24 kHz). */
	buildAudioMessage(pcmBase64: string): Record<string, unknown>;
	/** The events of one parsed server message. */
	parseMessage(message: unknown): TranslationProviderEvent[];
	/**
	 * The failure a provider close reports, or undefined for a close that is not one (it is then
	 * `remote` or `rejected`). Gemini reports a refused setup only as a close frame.
	 */
	closeFailure(code: number | undefined, reason: string | undefined): string | undefined;
	/**
	 * Whether a close is the provider's documented inactivity close: a drop, not a failure, logged at info and
	 * not counted as an unexpected close (Gemini's 1008 "client inactivity"; never for OpenAI and xAI).
	 */
	inactivityClose(code: number | undefined, reason: string | undefined): boolean;
}

function sessionAudioMessage(pcmBase64: string): Record<string, unknown> {
	// The translation endpoints of OpenAI and xAI take only the "session."-prefixed client message types:
	// session.update, session.input_audio_buffer.append and session.close. VAD and response triggering are
	// handled server-side automatically.
	return { type: 'session.input_audio_buffer.append', audio: pcmBase64 };
}

/** The events of one server message of the "session.*" protocol (OpenAI and xAI). */
function parseSessionMessage(message: unknown, serverTranscriptFinals: boolean): TranslationProviderEvent[] {
	// JSON.parse can succeed and still yield null or a non-object (data was null, or the literal "null");
	// such a message is ignored.
	if (message === null || typeof message !== 'object' || typeof (message as { type?: unknown }).type !== 'string') {
		return [{ kind: 'other', label: 'non-object/typeless message' }];
	}
	const m = message as Record<string, any>;
	switch (m.type) {
		case 'session.created':
			return [{ kind: 'configure', detail: JSON.stringify(m.session ?? {}) }];
		case 'session.updated':
			return [{ kind: 'ready', detail: JSON.stringify(m.session ?? {}) }];
		case 'session.output_audio.delta':
			return typeof m.delta === 'string' && m.delta ? [{ kind: 'audio', pcm: m.delta }] : [];
		case 'session.output_transcript.delta':
			return typeof m.delta === 'string' && m.delta ? [{ kind: 'transcriptDelta', text: m.delta }] : [];
		case 'session.output_transcript.updated':
			// A per-segment final (xAI). On a provider without server finals it falls through to the generic
			// debug line, so an endpoint that starts sending it is visible when debugging.
			if (serverTranscriptFinals) {
				return [
					{
						kind: 'transcriptFinal',
						text: typeof m.text === 'string' ? m.text : '',
						...(typeof m.segment_id === 'string' ? { segment: m.segment_id } : {}),
					},
				];
			}
			return [{ kind: 'other', label: m.type }];
		case 'error':
			return [{ kind: 'error', frame: m, message: String(m.error?.message ?? '') }];
		default:
			return [{ kind: 'other', label: m.type }];
	}
}

// Supported target languages for the gpt-realtime-translate endpoint.
// From https://github.com/openai/openai-cookbook examples/voice_solutions/realtime_translation_guide/.
const OPENAI_TARGET_LANGUAGES = new Set([
	'en', 'es', 'pt', 'fr', 'ja', 'ru', 'zh', 'de', 'ko', 'hi', 'id', 'vi', 'it',
]);

const LANGUAGE_NAME_TO_ISO: Record<string, string> = {
	english: 'en',
	spanish: 'es',
	portuguese: 'pt',
	french: 'fr',
	japanese: 'ja',
	russian: 'ru',
	chinese: 'zh',
	mandarin: 'zh',
	german: 'de',
	korean: 'ko',
	hindi: 'hi',
	indonesian: 'id',
	vietnamese: 'vi',
	italian: 'it',
	dutch: 'nl',
	arabic: 'ar',
	turkish: 'tr',
	polish: 'pl',
	ukrainian: 'uk',
	swedish: 'sv',
};

/** The ISO code for an English language name, or undefined. An own-property lookup: `__proto__` or
 * `constructor` as a requested language must not come back as an object. */
function languageNameToIso(name: string): string | undefined {
	return Object.prototype.hasOwnProperty.call(LANGUAGE_NAME_TO_ISO, name) ? LANGUAGE_NAME_TO_ISO[name] : undefined;
}

function normalizeOpenAITargetLanguage(input: string): string {
	const lower = input.trim().toLowerCase();
	if (OPENAI_TARGET_LANGUAGES.has(lower)) return lower;
	const mapped = languageNameToIso(lower);
	if (mapped && OPENAI_TARGET_LANGUAGES.has(mapped)) return mapped;
	throw new Error(
		`Unsupported target language "${input}". Supported: ${Array.from(OPENAI_TARGET_LANGUAGES).join(', ')}`,
	);
}

// xAI documents "any non-empty tag", but a free-form string would let a typo through to a paid session,
// so the tag must have the BCP-47 shape jitsi-meet sends (the same check as text translation's). The
// primary subtag is lowercased; the rest keep the caller's case (`zh-CN`, `zh-Hant`), since xAI's
// acceptance was probed only with bare two-letter codes and BCP-47 is case-insensitive anyway.
function normalizeXAITargetLanguage(input: string): string {
	const trimmed = input.trim();
	const mapped = languageNameToIso(trimmed.toLowerCase());
	if (mapped) return mapped;
	if (isValidTargetLanguage(trimmed)) {
		const [primary, ...rest] = trimmed.split('-');
		return [primary.toLowerCase(), ...rest].join('-');
	}
	throw new Error(`Unsupported target language "${input}": expected a BCP-47 language tag such as "es" or "zh-CN"`);
}

// Gemini takes a fixed list of 79 codes (./geminiProvider.ts). A code outside it is refused at connect,
// so the direction is never opened: the server would accept the setup and then close with 1007, a reopen
// loop (paced, but each try a session start).
function normalizeGeminiTargetLanguage(input: string): string {
	const mapped = languageNameToIso(input.trim().toLowerCase());
	const code = geminiTargetLanguage(mapped ?? input);
	if (code) return code;
	throw new Error(`Unsupported target language "${input}": not one of the ${GEMINI_TARGET_LANGUAGES.length} Gemini codes`);
}

/**
 * Normalise a target language to the code a provider takes: lowercase for OpenAI; for xAI the primary
 * subtag lowercased and the rest as given; for Gemini the listed code (`zh-Hans`). English language names
 * like "spanish" are mapped. Throws with a user-facing message when unsupported. Used for the
 * `?lang=` dev path (server.ts, worker/handleTranslate.ts) and, re-exported from
 * TranslatorConnection, by the proxy for the bridge's `sources` requests.
 */
export function normalizeTargetLanguage(input: string, provider: TranslationProviderId = 'openai'): string {
	switch (provider) {
		case 'xai':
			return normalizeXAITargetLanguage(input);
		case 'gemini':
			return normalizeGeminiTargetLanguage(input);
		case 'openai':
			return normalizeOpenAITargetLanguage(input);
		default:
			return unknownProvider(provider);
	}
}

/** Fails the type check when a provider id is added and a switch over the ids does not handle it. */
function unknownProvider(id: never): never {
	throw new Error(`unknown translation provider: ${String(id)}`);
}

/** The provider the deployment defaults to when a connection names none. */
export function defaultTranslationProvider(config: TranslationRuntimeConfig): TranslationProviderId {
	return config.provider ?? 'openai';
}

let warnedUnknownConfiguredProvider = false;

/**
 * The deployment's configured provider (`TRANSLATION_PROVIDER`), case-insensitively: unset → openai;
 * an unknown value → openai too, reported through `warn` once per process or isolate (the runtimes
 * are built per connection, so the check runs on every connect).
 */
export function resolveConfiguredTranslationProvider(raw: string | undefined, warn: (message: string) => void): TranslationProviderId {
	const lower = raw?.trim().toLowerCase();
	if (!lower) return 'openai';
	if (isTranslationProviderId(lower)) return lower;
	if (!warnedUnknownConfiguredProvider) {
		warnedUnknownConfiguredProvider = true;
		warn(`TRANSLATION_PROVIDER=${raw} is not a known speech-to-speech provider (${TRANSLATION_PROVIDERS.join(', ')}); using openai`);
	}
	return 'openai';
}

/** Whether a provider has the credentials it needs in this deployment. */
export function isTranslationProviderAvailable(id: TranslationProviderId, config: TranslationRuntimeConfig): boolean {
	switch (id) {
		case 'xai':
			return !!config.xaiApiKey;
		case 'gemini':
			return !!config.geminiApiKey;
		case 'openai':
			return !!config.openaiApiKey;
		default:
			return unknownProvider(id);
	}
}

/**
 * Resolve the provider for a connection: the requested one (the `provider` URL parameter) or the
 * deployment default, which must be known and have a key. Otherwise returns an operator-facing
 * error message for the caller to refuse the upgrade with (every direction would fail at connect
 * anyway, so refusing early gives the bridge a clear signal), classified as `invalid` (the caller
 * named an unknown provider: a client error) or `unavailable` (no key for it: a deployment problem),
 * so the refusal can carry a 4xx or a 5xx accordingly.
 */
export function resolveTranslationProvider(
	requested: string | undefined,
	config: TranslationRuntimeConfig,
):
	| { provider: TranslationProviderId; error?: undefined; kind?: undefined }
	| { provider?: undefined; error: string; kind: 'invalid' | 'unavailable' } {
	const id = requested ? requested.toLowerCase() : defaultTranslationProvider(config);
	if (!isTranslationProviderId(id)) {
		return { kind: 'invalid', error: `Invalid translation provider: ${requested}. Valid providers are: ${TRANSLATION_PROVIDERS.join(', ')}` };
	}
	if (!isTranslationProviderAvailable(id, config)) {
		return { kind: 'unavailable', error: `Translation provider '${id}' is not available: its API key is not configured` };
	}
	return { provider: id };
}

export function getTranslationProvider(id: TranslationProviderId, config: TranslationRuntimeConfig): TranslationProviderSpec {
	if (id === 'gemini') {
		const model = config.geminiTranslationModel || GEMINI_DEFAULT_TRANSLATION_MODEL;
		return {
			id,
			name: 'Gemini',
			// The key goes in a header in both runtimes, so it is never part of a URL.
			url: GEMINI_TRANSLATION_ENDPOINT,
			apiKey: config.geminiApiKey ?? '',
			protocols: [],
			auth: { kind: 'header', header: 'x-goog-api-key' },
			handshake: 'setup',
			serverTranscriptFinals: false,
			defaultIdleCloseMs: GEMINI_DEFAULT_IDLE_CLOSE_MS,
			// The default copies the speaker's voice; a configured prebuilt voice applies to every direction.
			takesVoice: false,
			buildConfigureMessage: (targetLanguage) =>
				buildGeminiSetup({
					model,
					targetLanguage,
					voice: config.geminiVoice,
					echoTargetLanguage: config.geminiEchoTargetLanguage,
				}),
			buildAudioMessage: buildGeminiAudioMessage,
			parseMessage: parseGeminiMessage,
			closeFailure: geminiCloseFailure,
			inactivityClose: geminiInactivityClose,
		};
	}
	if (id === 'xai') {
		const configuredVoice = config.xaiVoice;
		// Stated once: the spec flag and the parser must agree, or finals are dropped silently.
		const serverTranscriptFinals = true;
		return {
			id,
			name: 'xAI',
			url: config.xaiTranslationUrl || XAI_TRANSLATIONS_ENDPOINT,
			apiKey: config.xaiApiKey ?? '',
			// With header auth xAI echoes no subprotocol, and a client that requested one then fails the
			// handshake; with subprotocol auth it echoes the auth subprotocol. So request none here.
			protocols: [],
			auth: { kind: 'bearer', subprotocolPrefix: 'xai-insecure-api-key.' },
			handshake: 'session',
			serverTranscriptFinals,
			defaultIdleCloseMs: XAI_DEFAULT_IDLE_CLOSE_MS,
			takesVoice: true,
			buildConfigureMessage: (targetLanguage, voice) => {
				// The direction's own voice, else the configured one unless xAI has refused it, else none.
				const chosen = voice ?? (configuredVoice !== undefined && !isVoiceRefused(configuredVoice) ? configuredVoice : undefined);
				return {
					type: 'session.update',
					session: {
						audio: {
							// Source captions are not needed: the bridge gets the source transcript from /transcribe.
							input: { transcription: false, format: { type: 'audio/pcm', rate: 24000 } },
							output: {
								language: targetLanguage,
								format: { type: 'audio/pcm', rate: 24000 },
								...(chosen ? { voice: chosen } : {}),
							},
						},
					},
				};
			},
			buildAudioMessage: sessionAudioMessage,
			parseMessage: (message) => parseSessionMessage(message, serverTranscriptFinals),
			closeFailure: () => undefined,
			inactivityClose: () => false,
		};
	}
	if (id !== 'openai') return unknownProvider(id);
	const openaiServerTranscriptFinals = false;
	return {
		id: 'openai',
		name: 'OpenAI',
		// The model (default gpt-realtime-translate, OPENAI_TRANSLATION_MODEL) is a query param. Requires
		// tier 1+ access. Docs: https://developers.openai.com/api/docs/models/gpt-realtime-translate
		url: `${OPENAI_TRANSLATIONS_ENDPOINT}?model=${encodeURIComponent(config.translationModel)}`,
		apiKey: config.openaiApiKey,
		protocols: ['realtime'],
		auth: { kind: 'bearer', subprotocolPrefix: 'openai-insecure-api-key.' },
		handshake: 'open',
		serverTranscriptFinals: openaiServerTranscriptFinals,
		defaultIdleCloseMs: 0,
		takesVoice: false,
		// Canonical session schema per openai/openai-cookbook examples/voice_solutions/realtime_translation_guide/:
		// the target language under audio.output.language as a 2-letter ISO code. The endpoint rejects
		// session.instructions, session.type, session.output_modalities, voice, etc. — the model is
		// purpose-built and intentionally unprompt-able to keep it translation-only.
		buildConfigureMessage: (targetLanguage) => ({
			type: 'session.update',
			session: { audio: { output: { language: targetLanguage } } },
		}),
		buildAudioMessage: sessionAudioMessage,
		parseMessage: (message) => parseSessionMessage(message, openaiServerTranscriptFinals),
		closeFailure: () => undefined,
		inactivityClose: () => false,
	};
}
