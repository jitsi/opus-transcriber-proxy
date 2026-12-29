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

import dotenv from 'dotenv';
import { ENDPOINT_NAME_RE, validateTags } from './utils';
import { mixConfigFromEnv } from './agent/mixConfig';
import { parseIntOrUndefined, parsePaceLeadMs } from './translate/env';

// Load environment variables from .env file
dotenv.config();

/** What loading the config warned about: said on stderr here (the logger does not exist yet) and again once the server listens. */
export const configWarnings: string[] = [];

function warnConfig(message: string): void {
	console.warn(message);
	configWarnings.push(message);
}

/**
 * An http(s) URL, or empty when unset. Checked only while `checked` (the feature reading it is on), and an unusable
 * value is dropped with a warning rather than thrown: the Worker hands the variable to every container, so a typo
 * would otherwise crash-loop the fleet, the endpoints that never read it included.
 */
function httpUrlOrEmpty(name: string, raw: string | undefined, checked: boolean): string {
	const value = raw || '';
	if (!value || !checked) return value;
	let protocol: string | undefined;
	try {
		protocol = new URL(value).protocol;
	} catch {
		// reported below
	}
	if (protocol === 'http:' || protocol === 'https:') return value;
	warnConfig(`${name}=${JSON.stringify(value)} is not an http(s) URL; ignoring it`);
	return '';
}

/**
 * A JSON object that maps endpoint names to wss URLs, for example
 * `{"eu":"wss://eu-west-1.api.x.ai/v1/stt"}`. A connection picks an entry by name, so a caller can
 * only choose among the URLs that the operator configured. An unusable entry is dropped with a
 * warning that names the entry but never prints the URL: the Worker hands the variable to every
 * container, so one bad entry must not stop the others, and a URL in a log can carry credentials.
 *
 * The `x.ai` host rule and the default-port rule apply only to a KV override (`url()` in
 * worker/vars.ts). Here a `wss` URL on any host is accepted, and XAI_STT_URL itself is not
 * validated at all: the container env is set by the operator, and KV is the path that a less
 * trusted edit can reach.
 *
 * `dropped` counts what was lost: each entry that was not usable, or 1 when the whole value was
 * unusable. The server logs it at start. A value of `{}` drops nothing.
 */
export function parseEndpointMap(name: string, raw: string | undefined): { map: ReadonlyMap<string, string>; dropped: number } {
	const map = new Map<string, string>();
	if (!raw || raw.trim() === '') return { map, dropped: 0 };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		// The SyntaxError message names the position and the token, never the value.
		warnConfig(`${name} is not valid JSON (${error instanceof Error ? error.message : String(error)}); ignoring it`);
		return { map, dropped: 1 };
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
		warnConfig(`${name} must be a JSON object that maps names to wss URLs; ignoring it`);
		return { map, dropped: 1 };
	}
	let dropped = 0;
	for (const [key, value] of Object.entries(parsed)) {
		const label = JSON.stringify(key.slice(0, 40));
		// A map key is not lower-cased, unlike the URL parameter: an entry named "EU" is dropped.
		if (!ENDPOINT_NAME_RE.test(key)) {
			warnConfig(
				`${name} has the entry name ${label}, which is not 1 to 32 characters of a-z, 0-9 and hyphen that start with a letter or digit; ignoring that entry`,
			);
			dropped++;
			continue;
		}
		// The URL is logged when a connection opens, so it may carry no credentials, and a query
		// string would corrupt the stream URL that XAIBackend builds from it. The Worker applies the
		// same rule to a KV override (`url()` in worker/vars.ts). Surrounding whitespace is removed:
		// `new URL` ignores it, but it would stay in the stored value and end up in the stream URL.
		const url = typeof value === 'string' ? value.trim() : '';
		let usable = false;
		try {
			const parsedUrl = new URL(url);
			usable = parsedUrl.protocol === 'wss:' && !parsedUrl.username && !parsedUrl.password && !url.includes('?') && !url.includes('#');
		} catch {
			// not a URL: reported below
		}
		if (!usable) {
			warnConfig(`${name} entry ${label} is not a wss URL without credentials, query or fragment; ignoring that entry`);
			dropped++;
			continue;
		}
		map.set(key, url);
	}
	return { map, dropped };
}

const xaiSttEndpoints = parseEndpointMap('XAI_STT_ENDPOINTS', process.env.XAI_STT_ENDPOINTS);

/**
 * An env var restricted to a fixed set of values. A value outside the set falls back to the default
 * with a warning, rather than being cast and silently misread: an operator who sets XAI_ENCODING=pcm
 * should learn that it meant nothing.
 */
function oneOf<T extends string>(name: string, raw: string | undefined, allowed: readonly T[], fallback: T): T {
	if (raw === undefined || raw.trim() === '') return fallback;
	const value = raw.trim().toLowerCase(); // XAI_ENCODING=Opus means opus
	if ((allowed as readonly string[]).includes(value)) return value as T;
	warnConfig(`${name}=${JSON.stringify(raw)} is not one of ${allowed.join('|')}; using ${fallback}`);
	return fallback;
}

/**
 * A comma-separated list of TCP ports; unset or empty gives an empty list. An entry that is not a port is reported
 * and dropped, and a value left with no port allows 443 only: a typo must not open every port.
 */
function portList(name: string, raw: string | undefined): number[] {
	const entries = (raw || '').split(',').map(p => p.trim()).filter(p => p);
	const ports = entries.filter(p => /^\d{1,5}$/.test(p) && Number(p) >= 1 && Number(p) <= 65535).map(Number);
	if (ports.length === entries.length) return ports;
	warnConfig(`${name}=${JSON.stringify(raw)} has an entry that is not a TCP port; ${ports.length > 0 ? 'ignoring it' : 'allowing port 443 only'}`);
	return ports.length > 0 ? ports : [443];
}

/**
 * The deny list, each entry spelled the way an endpoint URL's host is compared. An entry that is not a host is
 * reported and dropped: unlike a bad allowlist entry it would deny nothing, and without a sign.
 */
function deniedHostList(name: string, raw: string | undefined): string[] {
	const hosts: string[] = [];
	for (const entry of (raw || '').split(',').map(h => h.trim()).filter(h => h)) {
		const bare = entry.replace(/^\./, '').replace(/\.+$/, '');
		// A colon is an IPv6 literal's, which a URL spells in brackets; a host:port entry then fails to parse.
		const literal = bare.includes(':') && !bare.startsWith('[') ? `[${bare}]` : bare;
		let host = '';
		try {
			const url = new URL(`wss://${literal}`);
			if (!/[\s/?#@*\\]/.test(bare) && url.port === '') host = url.hostname;
		} catch {
			// Reported below.
		}
		if (host === '') {
			warnConfig(`${name} entry ${JSON.stringify(entry)} is not a host name or address, so it denies nothing; ignoring it`);
			continue;
		}
		hosts.push(entry.startsWith('.') ? `.${host}` : host);
	}
	return hosts;
}

/** A whole number of milliseconds above zero; anything else is reported and the default used. */
function positiveMs(name: string, raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === '') return fallback;
	const value = /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN;
	if (Number.isSafeInteger(value) && value > 0) return value;
	warnConfig(`${name}=${JSON.stringify(raw)} is not a whole number of milliseconds above 0; using ${fallback}`);
	return fallback;
}

/** The most terms that the Gemini Live API takes in `inputAudioTranscription.customVocabulary`. */
export const GEMINI_MAX_CUSTOM_VOCABULARY = 1000;
export const GEMINI_ROTATE_AFTER_DEFAULT_MS = 480_000;
/** The shortest rotation period. A shorter one replaces the connection all the time. */
export const GEMINI_ROTATE_AFTER_MIN_MS = 60_000;
/**
 * The longest rotation period. The hard deadline is 60 s later (560 s), before the API closes the
 * connection at about 590 s, with time left for the setup of the replacement.
 */
export const GEMINI_ROTATE_AFTER_MAX_MS = 500_000;

/** GEMINI_ROTATE_AFTER_MS: 0 (no timed rotation), or a whole number of ms that is moved into the allowed range. */
function parseGeminiRotateAfterMs(raw: string | undefined): number {
	if (raw === undefined || raw.trim() === '') return GEMINI_ROTATE_AFTER_DEFAULT_MS;
	if (!/^\s*\d+\s*$/.test(raw)) {
		warnConfig(`GEMINI_ROTATE_AFTER_MS is not a whole number of milliseconds; using ${GEMINI_ROTATE_AFTER_DEFAULT_MS}`);
		return GEMINI_ROTATE_AFTER_DEFAULT_MS;
	}
	const value = Number(raw);
	if (value === 0) return 0;
	if (value < GEMINI_ROTATE_AFTER_MIN_MS) {
		warnConfig(`GEMINI_ROTATE_AFTER_MS=${value} is below ${GEMINI_ROTATE_AFTER_MIN_MS}; using ${GEMINI_ROTATE_AFTER_MIN_MS}`);
		return GEMINI_ROTATE_AFTER_MIN_MS;
	}
	if (value > GEMINI_ROTATE_AFTER_MAX_MS) {
		warnConfig(`GEMINI_ROTATE_AFTER_MS=${value} is above ${GEMINI_ROTATE_AFTER_MAX_MS}; using ${GEMINI_ROTATE_AFTER_MAX_MS}`);
		return GEMINI_ROTATE_AFTER_MAX_MS;
	}
	return value;
}

/** GEMINI_CUSTOM_VOCABULARY: comma-separated, so a term cannot contain a comma. Keeps the first 1000 terms. */
function parseGeminiVocabulary(raw: string | undefined): string[] {
	const terms = (raw || '')
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	if (terms.length > GEMINI_MAX_CUSTOM_VOCABULARY) {
		warnConfig(
			`GEMINI_CUSTOM_VOCABULARY has ${terms.length} terms; the API takes ${GEMINI_MAX_CUSTOM_VOCABULARY}, so only the first ${GEMINI_MAX_CUSTOM_VOCABULARY} are sent`,
		);
		return terms.slice(0, GEMINI_MAX_CUSTOM_VOCABULARY);
	}
	return terms;
}

if (process.env.GEMINI_TRANSCRIPTION_PROMPT) {
	warnConfig('GEMINI_TRANSCRIPTION_PROMPT is set, but the Gemini transcription model takes no prompt; the value is ignored');
}

function parseIntOrDefault(value: string | undefined, defaultValue: number): number {
	if (!value) return defaultValue;
	const parsed = parseInt(value, 10);
	return isNaN(parsed) ? defaultValue : parsed;
}

function parseJsonOrDefault<T>(value: string | undefined, defaultValue: T): T {
	if (!value) return defaultValue;
	try {
		return JSON.parse(value) as T;
	} catch {
		return defaultValue;
	}
}

function parseFloatOrUndefined(value: string | undefined): number | undefined {
	if (value === undefined || value === '') return undefined;
	const parsed = parseFloat(value);
	return isNaN(parsed) ? undefined : parsed;
}

/** Reads GLADIA_ENDPOINTING. Gladia takes 0.01 to 10 seconds and refuses the session otherwise. */
function parseGladiaEndpointing(raw: string | undefined): number {
	const fallback = 0.3;
	if (!raw) return fallback;
	const seconds = Number(raw);
	if (seconds >= 0.01 && seconds <= 10) return seconds;
	warnConfig(`GLADIA_ENDPOINTING=${raw} is not between 0.01 and 10 seconds; using ${fallback}`);
	return fallback;
}

function parseAndValidateTags(value: string | undefined): string[] {
	if (!value) return [];
	const tags = value.split(',').map((t) => t.trim()).filter((t) => t);
	validateTags(tags);
	return tags;
}

export type Provider = 'openai' | 'openai_custom' | 'gemini' | 'deepgram' | 'xai' | 'mistral' | 'gladia' | 'dummy';

export const config = {
	// Provider priority list (comma-separated, first available is default)
	// Example: "openai,gemini,deepgram" means try openai first, then gemini, then deepgram
	providersPriority: (process.env.PROVIDERS_PRIORITY || 'openai,deepgram,gemini').split(',').map((p) => p.trim()) as Provider[],

	// Enable dummy provider (for testing/statistics only)
	enableDummyProvider: process.env.ENABLE_DUMMY_PROVIDER === 'true',

	// Enable openai_custom provider (credentials come per-request via URL param + header)
	enableOpenAICustomProvider: process.env.ENABLE_OPENAI_CUSTOM_PROVIDER === 'true',

	// Require wss:// for openai_custom provider URL (default true; set to false to allow ws://)
	openaiCustomRequireWss: process.env.OPENAI_CUSTOM_REQUIRE_WSS !== 'false',

	// Opus codec backend: 'wasm' (Emscripten, default; required when running in a Worker) or
	// 'native' (libopus N-API addon, container-only — faster, needs the compiled .node addon).
	opus: {
		backend: (process.env.OPUS_BACKEND === 'native' ? 'native' : 'wasm') as 'native' | 'wasm',
	},

	// OpenAI configuration
	openai: {
		apiKey: process.env.OPENAI_API_KEY || '',
		model: process.env.OPENAI_MODEL || 'gpt-4o-mini-transcribe',
		transcriptionPrompt: process.env.OPENAI_TRANSCRIPTION_PROMPT || undefined,
		turnDetection: parseJsonOrDefault(process.env.OPENAI_TURN_DETECTION, {
			type: 'server_vad',
			threshold: 0.5,
			prefix_padding_ms: 300,
			silence_duration_ms: 300,
		}),
	},

	// Gemini configuration
	gemini: {
		apiKey: process.env.GEMINI_API_KEY || '',
		// The dedicated speech-to-text model of the Live API (see GeminiBackend.ts).
		model: process.env.GEMINI_MODEL || 'gemini-transcribe-live-1',
		// BCP-47 language hints, comma-separated (e.g. "en-US,bg-BG"). Empty = automatic detection,
		// with code-switching. A per-connection `lang` replaces this list.
		languageCodes: (process.env.GEMINI_LANGUAGE_CODES || '')
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean),
		// Terms to bias the recognition to (at most the first 1000).
		customVocabulary: parseGeminiVocabulary(process.env.GEMINI_CUSTOM_VOCABULARY),
		// One Live API connection lasts at most 10 minutes. Replace it after this many ms, at the next
		// pause in speech (or 60 s later in any case). 0 disables the timed rotation; a goAway from the
		// server still replaces the connection. Other values are moved into 60000..500000.
		rotateAfterMs: parseGeminiRotateAfterMs(process.env.GEMINI_ROTATE_AFTER_MS),
	},

	// xAI configuration
	xai: {
		apiKey: process.env.XAI_API_KEY || '',
		sttUrl: process.env.XAI_STT_URL || 'wss://api.x.ai/v1/stt',
		// Named STT endpoints. A connection that carries `xai_stt_endpoint=<name>` connects to that
		// entry instead of `sttUrl`. server.ts rejects a name that is not in the map.
		sttEndpoints: xaiSttEndpoints.map,
		// How many entries of XAI_STT_ENDPOINTS were not usable (logged at start by server.ts).
		sttEndpointsDropped: xaiSttEndpoints.dropped,
		language: process.env.XAI_LANGUAGE || undefined,
		diarize: process.env.XAI_DIARIZE === 'true',
		includeLanguage: process.env.XAI_INCLUDE_LANGUAGE === 'true',
		// Silence-based finalization — the right finalizer for our one-stream-per-
		// participant topology (no speaker turns to detect). Default 850ms (tuned with
		// jitsi/skynet STT); xAI's own default (10ms) is far too choppy. Overridable
		// per-connection via the `endpointing` URL param.
		endpointing: parseIntOrDefault(process.env.XAI_ENDPOINTING, 850),
		// smart_turn is end-of-turn detection for a MULTI-speaker single stream. We run
		// one WS per participant, so there are no turns — it just holds finals across
		// mid-sentence pauses, producing very long chunks. Disabled by default
		// (undefined = not sent); opt in via XAI_SMART_TURN or the `smart_turn` URL param.
		smartTurn: process.env.XAI_SMART_TURN !== undefined ? parseFloat(process.env.XAI_SMART_TURN) : undefined,
		smartTurnTimeout: parseIntOrDefault(process.env.XAI_SMART_TURN_TIMEOUT, 500),
		// Bounded retry with exponential backoff for a rejected/failed WS handshake.
		// xAI documents a 503 on STT as "backend temporarily unavailable — retry with
		// backoff" (explicitly not a 429 rate limit), so a short retry inside connect()
		// rides out a provider blip instead of dropping the participant and immediately
		// reconnecting with no backoff. Defaults: 4 attempts, 250/500/1000ms (±25%
		// jitter) between them — ~1.75s of added latency worst case before giving up.
		connectAttempts: parseIntOrDefault(process.env.XAI_CONNECT_ATTEMPTS, 4),
		connectBackoffMs: parseIntOrDefault(process.env.XAI_CONNECT_BACKOFF_MS, 250),
		// Consumer-side "roll-own" granular finalization. xAI commits a final only on its
		// end-of-turn speech_final (the whole turn at once), so a long turn's text lands AFTER
		// other speakers' short acks in the stored transcript (the GT-meeting ordering bug). When
		// enabled, we instead commit a STABLE PREFIX of xAI's growing hypothesis incrementally so
		// the turn interleaves in order. Off by default — it is a behavioral change from the
		// deliberate one-final-per-turn model, so it ships behind a flag for A/B. Defaults tuned
		// live (see unreal-agents/experiments/xai-vs-deepgram-finalization): a ~1000ms stability
		// window with 3 guard words drives the word-revision cost to ~0 while first commit stays
		// ~3s (well under Deepgram's ~5s) and ordering is preserved. Overridable per-connection via
		// the `xai_granular_finals` / `xai_granular_stability_ms` / `xai_granular_guard_words`
		// URL params.
		granularFinals: process.env.XAI_GRANULAR_FINALS === 'true', // Default false
		granularStabilityMs: parseIntOrDefault(process.env.XAI_GRANULAR_STABILITY_MS, 1000),
		granularGuardWords: parseIntOrDefault(process.env.XAI_GRANULAR_GUARD_WORDS, 3),
		granularMinWords: parseIntOrDefault(process.env.XAI_GRANULAR_MIN_WORDS, 5),
		// Upper bound on how long a turn can go without a final in the default (one final per
		// turn) mode. xAI commits the segments of a turn with is_final=true as it goes, but only
		// the end-of-turn speech_final produces a final, and speech_final needs `endpointing` ms
		// of silence — a speaker who never pauses that long gets no final at all. Once a turn is
		// older than this, its committed segments are emitted as a final — by a per-turn timer
		// when it reaches the cap, or by the next commit past it; the later speech_final then
		// emits only the rest. 0 disables the cap and the word budget below with it.
		maxTurnMs: parseIntOrDefault(process.env.XAI_MAX_TURN_MS, 4000),
		// Word budget for the held segments, so what the cap releases is caption-sized rather than
		// whatever accumulated before the clock ran out (captioning guides put a block at ~2 lines,
		// 6 s, 20-40 words). The held segments go out once they hold at least the soft budget AND
		// the last one ends a sentence, or at the hard ceiling regardless; a single committed
		// segment longer than the ceiling is cut at its largest inter-word pause (xAI's word
		// timestamps) or, failing that, at a sentence end, into pieces between the two budgets.
		// The time cap stays as the backstop for a slow speaker who never fills the budget.
		// 0 disables that budget (soft 0 = never flush early on a sentence end; hard 0 = never
		// flush or split on size).
		turnSoftMaxWords: parseIntOrDefault(process.env.XAI_TURN_SOFT_MAX_WORDS, 20),
		turnHardMaxWords: parseIntOrDefault(process.env.XAI_TURN_HARD_MAX_WORDS, 35),
		// How long after the idle flush (forceCommit) to wait for xAI's speech_final before ending the
		// turn without it (see the long-turn cap). xAI answers a `finalize` within ~0.15 s and the
		// injected silence within ~0.5 s when it answers at all; it has been seen not to.
		idleTurnEndGraceMs: parseIntOrDefault(process.env.XAI_IDLE_TURN_END_GRACE_MS, 3000),
		// What the backend sends xAI: 'l16' decodes the client's Opus to 16 kHz PCM (xAI's native
		// rate); 'opus' passes the client's raw Opus packets through unchanged, one per frame, which
		// xAI accepts (verified: same transcript, labels and timestamps as PCM) and which saves a
		// decode per participant and the PCM bandwidth to xAI. Only raw Opus is passed through; Ogg
		// input is still decoded, since xAI wants bare packets. Channel count is not a concern: an
		// Opus packet's channel layout is in the packet, and a decoder set up for one channel (xAI's,
		// like our own) downmixes a stereo-encoded packet itself, so mono- and stereo-encoded WebRTC
		// audio both pass. Only multistream (surround) Opus would need handling, and it needs the
		// Ogg/multistream framing that is not passed through anyway. Pass-through does forgo the
		// decoder's packet-loss concealment: a lost packet reaches xAI as a splice rather than 20 ms
		// of concealed audio, the trade Deepgram pass-through makes too.
		encoding: oneOf('XAI_ENCODING', process.env.XAI_ENCODING, ['l16', 'opus'] as const, 'l16'),
		// How forceCommit() finalizes the trailing utterance when a participant goes idle:
		// 'finalize' sends xAI's documented `{"type":"finalize"}` client message (speech_final in
		// ~0.15 s, stream stays open); 'silence' injects endpointing + 300 ms of PCM silence, the
		// pre-finalize method, kept as a rollback and usable only on the l16 path.
		idleFlush: oneOf('XAI_IDLE_FLUSH', process.env.XAI_IDLE_FLUSH, ['finalize', 'silence'] as const, 'finalize'),
	},

	// Deepgram configuration
	deepgram: {
		apiKey: process.env.DEEPGRAM_API_KEY || '',
		model: process.env.DEEPGRAM_MODEL || 'nova-2',
		language: process.env.DEEPGRAM_LANGUAGE || 'multi',
		encoding: (process.env.DEEPGRAM_ENCODING || 'opus') as 'opus' | 'linear16',
		punctuate: process.env.DEEPGRAM_PUNCTUATE === 'true',
		diarize: process.env.DEEPGRAM_DIARIZE === 'true',
		includeLanguage: process.env.DEEPGRAM_INCLUDE_LANGUAGE === 'true', // Default false
		mipOptOut: process.env.DEEPGRAM_MIP_OPT_OUT === 'true', // Default false; opt out of Model Improvement Program
		tags: parseAndValidateTags(process.env.DEEPGRAM_TAGS),
	},

	// Mistral (Voxtral realtime) configuration
	mistral: {
		apiKey: process.env.MISTRAL_API_KEY || '',
		model: process.env.MISTRAL_MODEL || 'voxtral-mini-transcribe-realtime-3',
	},

	// Gladia live configuration
	gladia: {
		apiKey: process.env.GLADIA_API_KEY || '',
		apiUrl: (process.env.GLADIA_API_URL || 'https://eu.api.gladia.io').replace(/\/+$/, ''),
		model: process.env.GLADIA_MODEL || 'solaria-3',
		// Languages to expect when the connection names none; empty = detect
		languages: (process.env.GLADIA_LANGUAGES || '')
			.split(',')
			.map((language) => language.trim())
			.filter(Boolean),
		// Seconds of silence that end an utterance
		endpointing: parseGladiaEndpointing(process.env.GLADIA_ENDPOINTING),
	},

	// Endpoint enablement (per container/worker). Transcribe/translate default true. The agent
	// endpoint defaults FALSE: it dials out to arbitrary customer WebSocket endpoints, so it must
	// be an explicit deployment decision (ENABLE_AGENT=true).
	enableTranscribe: process.env.ENABLE_TRANSCRIBE !== 'false',
	enableTranslate: process.env.ENABLE_TRANSLATE !== 'false',
	enableAgent: process.env.ENABLE_AGENT === 'true',

	agent: {
		// Require wss:// for the customer endpoint URL (AGENT_REQUIRE_WSS=false allows ws:// for dev).
		requireWss: process.env.AGENT_REQUIRE_WSS !== 'false',
		// How much agent audio (ms) may be released ahead of real time by the pacer, read as the translation
		// lead is (the pacer refuses a negative lead, and AgentProxy builds one per session, so a bad value
		// must be caught here, not there). 0 is raised to one frame by the pacer: the agent path has no off switch.
		paceLeadMs: parsePaceLeadMs(process.env.AGENT_PACE_LEAD_MS, warnConfig, 'AGENT_PACE_LEAD_MS'),
		// The `mix` fan-in's options as this deployment sets them (AGENT_MIX_*): only the ones that are set and
		// usable, so the rest fall to their defaults. An agent's dial config overrides each one (agent/mixConfig.ts).
		mix: mixConfigFromEnv(process.env, warnConfig),
		// Shared secret gating the /agent WebSocket upgrade. When set, the caller (the bridge) must send a
		// matching X-Agent-Token header, so a network peer that reaches the proxy can't trigger a dial-out.
		// Unset disables the check (a warning is logged) — only safe when the proxy is strictly bridge-only.
		sharedSecret: process.env.AGENT_SHARED_SECRET || '',
		// Dev opt-in to serve /agent with no shared secret. Without it, an unset AGENT_SHARED_SECRET refuses every
		// upgrade: an unauthenticated /agent lets anyone reaching the proxy dial any agent with the customer's
		// credentials and drive its lifecycle reports.
		allowUnauthenticated: process.env.AGENT_ALLOW_UNAUTHENTICATED === 'true',
		// Optional allowlist of customer endpoint hosts (comma-separated, exact host or ".suffix" match). When
		// non-empty, the endpoint host must match. Empty = allow any PUBLIC host (private ranges always blocked).
		allowedHosts: (process.env.AGENT_ALLOWED_HOSTS || '').split(',').map(h => h.trim().toLowerCase())
			.filter(h => h),
		// Optional denylist of customer endpoint hosts, in the allowlist's syntax. A matching host is refused even
		// when the allowlist accepts it, and before any lookup; a hosted deployment lists its own zones here.
		deniedHosts: deniedHostList('AGENT_DENIED_HOSTS', process.env.AGENT_DENIED_HOSTS),
		// Optional list of the TCP ports a customer endpoint may use (comma-separated). A URL without a port counts
		// as its scheme's default, 443 for wss. Empty = any port.
		allowedPorts: portList('AGENT_ALLOWED_PORTS', process.env.AGENT_ALLOWED_PORTS),
		// How long (ms) the WebSocket to the customer endpoint has to open before the dial fails.
		dialTimeoutMs: positiveMs('AGENT_DIAL_TIMEOUT_MS', process.env.AGENT_DIAL_TIMEOUT_MS, 30000),
		// Dev/same-host opt-in: skip the private/internal-address SSRF denylist so the agent endpoint may be on
		// localhost or an internal IP. Removes SSRF protection - never enable where untrusted callers can reach
		// the /agent endpoint.
		allowPrivateEndpoints: process.env.AGENT_ALLOW_PRIVATE_ENDPOINTS === 'true',
		// Honor the dev-only ?endpoint= query param (otherwise the endpoint comes from the provisioning API).
		allowEndpointParam: process.env.AGENT_ALLOW_ENDPOINT_PARAM === 'true',
		// Base URL of the provisioning API's internal routes (prosody's /voice-agent or the JaaS gateway). The
		// gateway fetches each agent's dial config from it by id (GET dial) and reports the media leg to it (POST
		// status): active when the customer socket opens, failed when the dial fails, ended on the agent's end.
		// Unset (or not an http(s) URL, dropped with a warning while ENABLE_AGENT is on), only the dev ?endpoint= path can
		// dial and the agent never advances past jicofo's `connecting`.
		provisioningUrl: httpUrlOrEmpty('AGENT_PROVISIONING_URL', process.env.AGENT_PROVISIONING_URL, process.env.ENABLE_AGENT === 'true'),
		provisioningToken: process.env.AGENT_PROVISIONING_TOKEN || '',
		// Host header override for a prosody that routes HTTP by virtual host.
		provisioningHost: process.env.AGENT_PROVISIONING_HOST || '',
		// "haproxy": the API sits behind a sharded deployment's HAProxy, which routes each call to the shard holding
		// the room from the tenant path prefix and a ?room= parameter the client adds. Default "direct".
		provisioningRouting: oneOf('AGENT_PROVISIONING_ROUTING', process.env.AGENT_PROVISIONING_ROUTING, ['direct', 'haproxy'] as const, 'direct'),
	},

	// Text translation: translate each final transcript into the target languages the bridge
	// requests in the `sources` control event. Distinct from the /translate endpoint, which is
	// speech-to-speech. Disabled by default; requested languages are ignored while it is off.
	textTranslation: {
		enabled: process.env.ENABLE_TEXT_TRANSLATION === 'true',

		// Priority order for choosing the translator, same semantics as PROVIDERS_PRIORITY for
		// transcription: the first entry that is available (its API key is set) becomes the default,
		// and a connection can override it with the `text_translation_provider` URL parameter.
		// LLM-first by default: those take conversation context, which a bare sentence often needs
		// for pronouns, gender and formality. `google` (dedicated MT) is cheaper per character but
		// context-free, so it is last.
		providersPriority: (process.env.TEXT_TRANSLATION_PROVIDERS_PRIORITY || 'openai,gemini,xai,google')
			.split(',')
			.map((p) => p.trim())
			.filter((p) => p),

		// The 'stub' translator does not translate: it puts the target language before the text
		// ("hello" -> "[FR] hello") so the signalling path can be exercised with no provider. Like
		// the dummy transcription provider it is available only when explicitly enabled, so it can
		// never be picked up in a deployment that simply has no keys.
		enableStub: process.env.ENABLE_TEXT_TRANSLATION_STUB === 'true',

		// How many past finals of the session to pass as context, and a cap on their total size so
		// a long meeting cannot grow the prompt without bound. 0 turns disables context entirely.
		historyTurns: parseIntOrDefault(process.env.TEXT_TRANSLATION_HISTORY_TURNS, 6),
		historyMaxChars: parseIntOrDefault(process.env.TEXT_TRANSLATION_HISTORY_MAX_CHARS, 2000),

		// Whether to tell the translator who spoke each turn, as a synthetic per-session label
		// ("Speaker 1"). It helps the model tell a reply from a continuation. Labels are prompt-only
		// and are stripped from the output; set this to false to keep them out of the request too.
		includeSpeakers: process.env.TEXT_TRANSLATION_INCLUDE_SPEAKERS !== 'false',

		// Per-request timeout. A translation that takes longer than this is dropped: the original
		// transcript is already on the wire, and a very late subtitle is worse than none.
		timeoutMs: parseIntOrDefault(process.env.TEXT_TRANSLATION_TIMEOUT_MS, 10000),

		// LLM knobs shared by the openai/xai/gemini translators. All unset by default so each
		// model's own default applies — notably, the GPT-5 and Grok 4 families reject a
		// `temperature` other than 1, and a `max_completion_tokens` cap on a reasoning model can be
		// spent entirely on reasoning tokens, returning empty content.
		temperature: parseFloatOrUndefined(process.env.TEXT_TRANSLATION_TEMPERATURE),
		reasoningEffort: process.env.TEXT_TRANSLATION_REASONING_EFFORT || undefined,
		maxOutputTokens: parseIntOrUndefined(process.env.TEXT_TRANSLATION_MAX_OUTPUT_TOKENS),

		// Each provider's key defaults to the key that provider already uses for transcription, so a
		// deployment gets translation without new configuration. Set the dedicated variable to bill
		// translation separately or to use a key with different scopes.
		openai: {
			apiKey: process.env.TEXT_TRANSLATION_OPENAI_API_KEY || process.env.OPENAI_API_KEY || '',
			url: process.env.TEXT_TRANSLATION_OPENAI_URL || 'https://api.openai.com/v1/chat/completions',
			// Measured against the real API with the production prompt: ~0.5-0.9s per translation and
			// no reasoning tokens. gpt-5-nano spends ~750 reasoning tokens on the same prompt (~6s),
			// so it is a poor default despite the lower per-token price.
			model: process.env.TEXT_TRANSLATION_OPENAI_MODEL || 'gpt-4o-mini',
		},
		xai: {
			apiKey: process.env.TEXT_TRANSLATION_XAI_API_KEY || process.env.XAI_API_KEY || '',
			url: process.env.TEXT_TRANSLATION_XAI_URL || 'https://api.x.ai/v1/chat/completions',
			// The non-reasoning variant, for the same reason: the reasoning Grok 4 models spend
			// hundreds of reasoning tokens (3-17s measured) to translate one sentence.
			model: process.env.TEXT_TRANSLATION_XAI_MODEL || 'grok-4.20-0309-non-reasoning',
		},
		gemini: {
			apiKey: process.env.TEXT_TRANSLATION_GEMINI_API_KEY || process.env.GEMINI_API_KEY || '',
			baseUrl: process.env.TEXT_TRANSLATION_GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com',
			// Measured against the live API: ~0.5-0.7s per translation with no thinking tokens. The
			// 2.5 models the API still lists are refused for new keys ("no longer available to new
			// users"), so the default has to be a 3.x one.
			model: process.env.TEXT_TRANSLATION_GEMINI_MODEL || 'gemini-3.5-flash-lite',
			// Thinking controls, both unset by default and sent only when configured, because the two
			// model generations disagree about them: the 3.x models reject `thinkingBudget` outright
			// (HTTP 400) and take `thinkingLevel` instead, while 2.x takes only `thinkingBudget`.
			// Sending neither is right for the default model, which does no thinking anyway.
			thinkingBudget: parseIntOrUndefined(process.env.TEXT_TRANSLATION_GEMINI_THINKING_BUDGET),
			thinkingLevel: process.env.TEXT_TRANSLATION_GEMINI_THINKING_LEVEL || undefined,
		},
		google: {
			// Cloud Translation v2. Deliberately NO fallback to GEMINI_API_KEY: this is a different
			// API (translation.googleapis.com) and a Gemini/AI Studio key is not valid for it, so
			// falling back would make the provider look configured and then fail every request.
			apiKey: process.env.TEXT_TRANSLATION_GOOGLE_API_KEY || '',
			// The alternative to an API key: a service-account JSON key, which v2 also accepts (as an
			// OAuth2 bearer token). Falls back to the deployment's existing GOOGLE_CREDENTIALS_JSON,
			// so a deployment that already has a service account needs no new credential. Verified
			// against the live API: v2 works with a service-account token where v3 needs an extra IAM
			// permission. With neither this nor the API key set, the provider is unavailable and the
			// priority list skips it.
			credentialsJson:
				process.env.TEXT_TRANSLATION_GOOGLE_CREDENTIALS_JSON || process.env.GOOGLE_CREDENTIALS_JSON || '',
			url: process.env.TEXT_TRANSLATION_GOOGLE_URL || 'https://translation.googleapis.com/language/translate/v2',
		},
	},

	// Translation (/translate endpoint) configuration
	translation: {
		// Emit target-language transcript messages from the /translate path (to sendBack clients
		// and, when enabled, the dispatcher). Default true; set TRANSLATE_TRANSCRIPTS=false to
		// produce translated audio only.
		transcripts: process.env.TRANSLATE_TRANSCRIPTS !== 'false',
		// OpenAI speech-to-speech translation model (the /v1/realtime/translations endpoint).
		model: process.env.OPENAI_TRANSLATION_MODEL || 'gpt-realtime-translate',
		// API key for translation. Defaults to OPENAI_API_KEY; set OPENAI_TRANSLATION_API_KEY to use a
		// separate key/quota for translation (the realtime translate endpoint can be billed separately).
		apiKey: process.env.OPENAI_TRANSLATION_API_KEY || process.env.OPENAI_API_KEY || '',
		// Endpoint for live-translation audio-duration usage reports. Unset → reporting is a no-op.
		usageUrl: process.env.TRANSLATION_USAGE_URL || '',
		// Speech-to-speech provider used when a connection names none (`?provider=`): openai (default),
		// xai or gemini. Validated in nodeRuntime.ts. See src/translate/provider.ts for the differences.
		provider: process.env.TRANSLATION_PROVIDER?.toLowerCase() || 'openai',
		// xAI realtime translation. The key falls back to the transcription key, like the OpenAI one;
		// unset → the xai provider is unavailable.
		xaiApiKey: process.env.XAI_TRANSLATION_API_KEY || process.env.XAI_API_KEY || '',
		xaiUrl: process.env.XAI_TRANSLATION_URL || undefined,
		// xAI TTS voice id; unset → xAI's default voice (Ara). XAI_TRANSLATION_VOICES (a list spread over
		// speakers, read with its warnings in translate/nodeRuntime.ts) takes precedence; this voice is
		// then used only once every voice of the list has been refused by xAI.
		xaiVoice: process.env.XAI_TRANSLATION_VOICE || undefined,
		// Gemini live translation (gemini-4-live-translate). The key falls back to the transcription key;
		// unset → the gemini provider is unavailable. The voice is a prebuilt voice name; unset → the model
		// copies the speaker's voice. Echo: speak speech already in the target language again (default:
		// silence for it).
		geminiApiKey: process.env.GEMINI_TRANSLATION_API_KEY || process.env.GEMINI_API_KEY || '',
		geminiModel: process.env.GEMINI_TRANSLATION_MODEL || undefined,
		geminiVoice: process.env.GEMINI_TRANSLATION_VOICE || undefined,
		geminiEchoTargetLanguage: process.env.GEMINI_TRANSLATION_ECHO_TARGET_LANGUAGE === 'true',
		// Close a direction with no media for this long (ms) and reopen it on the next frame. Unset →
		// per provider: never for OpenAI, 120 s for xAI, which bills idle wall-clock time, 100 s for
		// Gemini, whose docs say it drops a session after 120 s without a client message. 0 disables.
		idleCloseMs: parseIntOrUndefined(process.env.TRANSLATION_IDLE_CLOSE_MS),
	},

	server: {
		port: parseIntOrDefault(process.env.PORT, 8080),
		host: process.env.HOST || '0.0.0.0',
	},
	forceCommitTimeout: parseIntOrDefault(process.env.FORCE_COMMIT_TIMEOUT, 2),
	broadcastTranscripts: process.env.BROADCAST_TRANSCRIPTS === 'true',
	broadcastTranscriptsMaxSize: parseIntOrDefault(process.env.BROADCAST_TRANSCRIPTS_MAX_SIZE, 5 * 1024), // Default 5 KB
	dumpWebSocketMessages: process.env.DUMP_WEBSOCKET_MESSAGES === 'true',
	dumpTranscripts: process.env.DUMP_TRANSCRIPTS === 'true',
	dumpBasePath: process.env.DUMP_BASE_PATH || '/tmp',
	logLevel: process.env.LOG_LEVEL || 'info',
	debug: process.env.DEBUG === 'true',
	useDispatcher: process.env.USE_DISPATCHER === 'true',

	// Dispatcher WebSocket configuration (for Node.js deployment)
	dispatcher: {
		wsUrl: process.env.DISPATCHER_WS_URL || '', // e.g., wss://dispatcher.example.com/ws
		headers: parseJsonOrDefault<Record<string, string>>(process.env.DISPATCHER_HEADERS, {}), // e.g., {"Authorization": "Bearer xxx"}
	},

	// Session resumption configuration
	sessionResumeEnabled: process.env.SESSION_RESUME_ENABLED !== 'false', // Default true
	sessionResumeGracePeriod: parseIntOrDefault(process.env.SESSION_RESUME_GRACE_PERIOD, 15), // seconds

	// OpenTelemetry configuration (container only)
	// Telemetry is disabled if OTLP_ENDPOINT is not set
	otlp: {
		endpoint: process.env.OTLP_ENDPOINT || '', // OTLP HTTP endpoint
		env: process.env.OTLP_ENV || '', // Environment label (e.g., dev, staging, prod)
		exportIntervalMs: parseIntOrDefault(process.env.OTLP_EXPORT_INTERVAL_MS, 60000), // Default 60s
		// Additional resource attributes as JSON
		resourceAttributes: parseJsonOrDefault<Record<string, string>>(process.env.OTLP_RESOURCE_ATTRIBUTES, {}),
		// Custom headers for authentication (e.g., CF Zero Trust, API keys)
		headers: parseJsonOrDefault<Record<string, string>>(process.env.OTLP_HEADERS, {}),
		// How many times to send the stale-marker export when the container stops. 0 disables.
		// A load balancer can pick a collector replica for each send, and each replica keeps its own
		// series. For example, with 2 replicas 8 sends miss one with a probability of about 0.8%.
		// This is an ugly stopgap: see sendStaleMarkers in telemetry/staleMarkers.ts for the real fix.
		staleMarkerSends: parseIntOrDefault(process.env.OTLP_STALE_MARKER_SENDS, 8),
	},
} as const;

/**
 * Check if a provider is available (has all required configuration)
 */
export function isProviderAvailable(provider: Provider): boolean {
	switch (provider) {
		case 'openai':
			return !!config.openai.apiKey;
		case 'openai_custom':
			return config.enableOpenAICustomProvider;
		case 'gemini':
			return !!config.gemini.apiKey;
		case 'deepgram':
			return !!config.deepgram.apiKey;
		case 'xai':
			return !!config.xai.apiKey;
		case 'mistral':
			return !!config.mistral.apiKey;
		case 'gladia':
			return !!config.gladia.apiKey;
		case 'dummy':
			return config.enableDummyProvider; // Dummy only available if explicitly enabled
		default:
			return false;
	}
}

/**
 * Get all available providers
 */
export function getAvailableProviders(): Provider[] {
	const allProviders: Provider[] = ['openai', 'openai_custom', 'gemini', 'deepgram', 'xai', 'mistral', 'gladia', 'dummy'];
	return allProviders.filter(isProviderAvailable);
}

/**
 * Get the default provider based on PROVIDERS_PRIORITY
 * Returns the first available provider from the priority list
 */
export function getDefaultProvider(): Provider | null {
	for (const provider of config.providersPriority) {
		if (isProviderAvailable(provider)) {
			return provider;
		}
	}
	return null;
}

/**
 * Validate that a provider name is valid
 */
export function isValidProvider(provider: string): provider is Provider {
	return provider === 'openai' || provider === 'openai_custom' || provider === 'gemini' || provider === 'deepgram' || provider === 'xai' || provider === 'mistral' || provider === 'gladia' || provider === 'dummy';
}
