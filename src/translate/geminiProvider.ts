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

// The wire protocol of Google's live speech-to-speech translation model (gemini-4-live-translate) on the
// Gemini Live API (BidiGenerateContent). Worker-safe (no Node imports). ./provider.ts builds the spec.
//
// Measured against the live API:
// - The client sends `setup` on open and the server answers `setupComplete` in 0.1-0.25 s. Audio goes as
//   `realtimeInput.audio`; `audio/pcm;rate=24000` works as well as the documented 16 kHz, so the proxy
//   sends the 24 kHz PCM it decodes for the other providers.
// - Translated audio comes as `serverContent.modelTurn.parts[].inlineData` (`audio/pcm;rate=24000`), one
//   250 ms chunk about every 250 ms: continuous at about real time, also during input silence (like OpenAI,
//   unlike xAI's bursts). The first audio comes about 2 s after the first speech.
// - The transcript of the translation comes as `serverContent.outputTranscription.text`, about once a
//   second, as append-only fragments. There is no final, no `turnComplete` and no `generationComplete`, so
//   the final is assembled at the talk-stop silence, as for OpenAI.
// - The server also sends, unasked, `inputTranscription` (the source text), `usageMetadata` (25 input and
//   25 output audio tokens per second of streamed audio, silence included) and `sessionResumptionUpdate`,
//   every second. None of them is used.
// - A setup the server refuses (a bad language code) gets `setupComplete` first and then close 1007 with
//   the reason as text: Gemini reports such failures as close frames, not as messages.
// - A session is capped at 60 min; the server sends `goAway` (with `timeLeft`, documented as about 50 s)
//   before it disconnects. The docs say the server closes a session with 1008 ("client inactivity")
//   after 120 s without a client message; a live probe that went silent after 2 s of audio was still
//   open after more than 10 min, so that close was not seen.

import type { TranslationProviderEvent } from './provider';

export const GEMINI_TRANSLATION_ENDPOINT =
	'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

export const GEMINI_DEFAULT_TRANSLATION_MODEL = 'gemini-4-live-translate';

/**
 * How long a Gemini direction may go without a media frame before the proxy closes it (ms). The docs say
 * the server closes a session after 120 s without a client message (1008, "client inactivity"; not seen in
 * a live probe); closing first makes the close the proxy's own (reason `idle`, reopened on the next frame)
 * instead of a provider drop.
 */
export const GEMINI_DEFAULT_IDLE_CLOSE_MS = 100_000;

/** The input format the proxy sends: the 24 kHz PCM16 mono it decodes for every provider. */
const INPUT_MIME_TYPE = 'audio/pcm;rate=24000';

/**
 * The target languages of gemini-4-live-translate, from https://aistudio.google.com/docs/live-api/live-translate
 * as listed when this was written: 78 languages in 79 codes, since Norwegian is listed under both `no` and `nb`.
 */
export const GEMINI_TARGET_LANGUAGES: readonly string[] = [
	'af',
	'ak',
	'sq',
	'am',
	'ar',
	'hy',
	'az',
	'eu',
	'be',
	'bn',
	'bg',
	'my',
	'ca',
	'zh-Hans',
	'zh-Hant',
	'hr',
	'cs',
	'da',
	'nl',
	'en',
	'et',
	'fil',
	'fi',
	'fr',
	'gl',
	'ka',
	'de',
	'el',
	'gu',
	'ha',
	'he',
	'hi',
	'hu',
	'is',
	'id',
	'it',
	'ja',
	'jv',
	'kn',
	'kk',
	'km',
	'rw',
	'ko',
	'lo',
	'lv',
	'lt',
	'mk',
	'ms',
	'ml',
	'mr',
	'mn',
	'ne',
	'no',
	'nb',
	'fa',
	'pl',
	'pt-BR',
	'pt-PT',
	'pa',
	'ro',
	'ru',
	'sr',
	'sd',
	'si',
	'sk',
	'sl',
	'es',
	'su',
	'sw',
	'sv',
	'ta',
	'te',
	'th',
	'tr',
	'uk',
	'ur',
	'uz',
	'vi',
	'zu',
];

const BY_LOWERCASE = new Map(GEMINI_TARGET_LANGUAGES.map((code) => [code.toLowerCase(), code]));

/**
 * Codes a client may send that are not in the list, mapped to the listed language they mean. `zh` and `pt`
 * are what jitsi-meet's default picker sends (OpenAI's list); a bare `pt` goes to Brazilian Portuguese.
 * The Portuguese of the other Portuguese-speaking countries follows the European norm, so their regional
 * tags go to `pt-PT`. `tl`, `iw` and `in` are the legacy codes of Filipino, Hebrew and Indonesian.
 */
const ALIASES: Record<string, string> = {
	zh: 'zh-Hans',
	'zh-cn': 'zh-Hans',
	'zh-sg': 'zh-Hans',
	'zh-my': 'zh-Hans',
	'zh-tw': 'zh-Hant',
	'zh-hk': 'zh-Hant',
	'zh-mo': 'zh-Hant',
	pt: 'pt-BR',
	'pt-ao': 'pt-PT',
	'pt-cv': 'pt-PT',
	'pt-gw': 'pt-PT',
	'pt-mo': 'pt-PT',
	'pt-mz': 'pt-PT',
	'pt-st': 'pt-PT',
	'pt-tl': 'pt-PT',
	tl: 'fil',
	iw: 'he',
	in: 'id',
};

function listedOrAlias(lower: string): string | undefined {
	const exact = BY_LOWERCASE.get(lower);
	if (exact) return exact;
	// An own-property lookup, so a requested `__proto__` or `constructor` is not found.
	return Object.prototype.hasOwnProperty.call(ALIASES, lower) ? ALIASES[lower] : undefined;
}

/**
 * The listed code for a requested target language, or undefined. The tag and then each shorter prefix of it
 * is looked up, as a listed code (case-insensitively) or an alias: `zh-Hans-CN` → `zh-Hans`, `es-MX` → `es`,
 * `iw-IL` → `he`.
 */
export function geminiTargetLanguage(input: string): string | undefined {
	const subtags = input.trim().toLowerCase().split('-');
	for (let n = subtags.length; n > 0; n--) {
		const code = listedOrAlias(subtags.slice(0, n).join('-'));
		if (code) return code;
	}
	return undefined;
}

export interface GeminiSetupOptions {
	model: string;
	targetLanguage: string;
	/** A prebuilt voice name; undefined → the model copies the speaker's voice. */
	voice?: string;
	/** Speak speech that is already in the target language again (default false: silence). */
	echoTargetLanguage?: boolean;
}

/** The `setup` message, sent on socket open. */
export function buildGeminiSetup(options: GeminiSetupOptions): Record<string, unknown> {
	const model = options.model.startsWith('models/') ? options.model : `models/${options.model}`;
	return {
		setup: {
			model,
			// The transcript of the translated speech. Always requested, whatever TRANSLATE_TRANSCRIPTS says;
			// TranslatorConnection decides whether to emit it.
			outputAudioTranscription: {},
			generationConfig: {
				responseModalities: ['AUDIO'],
				translationConfig: {
					targetLanguageCode: options.targetLanguage,
					...(options.echoTargetLanguage ? { echoTargetLanguage: true } : {}),
				},
				...(options.voice ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: options.voice } } } } : {}),
			},
		},
	};
}

/** One chunk of input audio: base64 PCM16 mono 24 kHz. */
export function buildGeminiAudioMessage(pcmBase64: string): Record<string, unknown> {
	return { realtimeInput: { audio: { data: pcmBase64, mimeType: INPUT_MIME_TYPE } } };
}

function isObject(value: unknown): value is Record<string, any> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A protobuf Duration in its JSON form ("50s", "49.5s") in ms, or undefined. */
function durationMs(value: unknown): number | undefined {
	if (typeof value !== 'string') return undefined;
	const match = /^(\d+(?:\.\d+)?)s$/.exec(value.trim());
	return match ? Math.round(Number(match[1]) * 1000) : undefined;
}

/** Whether an inline-data MIME type is the PCM16 24 kHz the encoder takes (an absent one is taken as that). */
function isPcm24k(mimeType: unknown): boolean {
	if (mimeType === undefined) return true;
	if (typeof mimeType !== 'string') return false;
	const lower = mimeType.toLowerCase().replace(/\s+/g, '');
	return lower.startsWith('audio/pcm') && (!lower.includes('rate=') || lower.includes('rate=24000'));
}

/** The events of one parsed server message. */
export function parseGeminiMessage(message: unknown): TranslationProviderEvent[] {
	if (!isObject(message)) return [{ kind: 'other', label: 'non-object message' }];
	const events: TranslationProviderEvent[] = [];
	if (message.setupComplete !== undefined) events.push({ kind: 'ready' });
	const content = message.serverContent;
	if (isObject(content)) {
		const parts = isObject(content.modelTurn) && Array.isArray(content.modelTurn.parts) ? content.modelTurn.parts : [];
		for (const part of parts) {
			const inline = isObject(part) ? part.inlineData : undefined;
			if (!isObject(inline) || typeof inline.data !== 'string' || !inline.data) continue;
			if (isPcm24k(inline.mimeType)) {
				events.push({ kind: 'audio', pcm: inline.data });
			} else {
				// The encoder takes only PCM16 24 kHz. A session that keeps sending another format would bill and
				// play nothing, so it fails the direction (logged at error, reopened with the paced backoff).
				const mimeType = String(inline.mimeType);
				events.push({
					kind: 'error',
					frame: { error: { code: 'unsupported_audio_format', message: mimeType } },
					message: `Gemini sent audio in an unsupported format: ${mimeType}`,
					errorType: 'audio_format',
				});
				break;
			}
		}
		const output = content.outputTranscription;
		if (isObject(output) && typeof output.text === 'string' && output.text) {
			events.push({ kind: 'transcriptDelta', text: output.text });
		}
	}
	if (message.goAway !== undefined) {
		const raw = isObject(message.goAway) ? message.goAway.timeLeft : undefined;
		events.push({ kind: 'goAway', timeLeftMs: durationMs(raw), ...(raw !== undefined ? { timeLeftRaw: String(raw) } : {}) });
	}
	if (message.error !== undefined) {
		// Not documented for this model (it reports failures as close frames), handled in case it comes.
		const error = isObject(message.error) ? message.error : { message: message.error };
		const text = typeof error.message === 'string' ? error.message : '';
		events.push({ kind: 'error', frame: { error }, message: text });
	}
	if (events.length === 0) {
		events.push({ kind: 'other', label: Object.keys(message).join(',') || 'empty message' });
	}
	return events;
}

/**
 * Whether a close is the documented inactivity close (1008 after 120 s with no client message): a provider
 * drop like xAI's idle drop, not a failure.
 */
export function geminiInactivityClose(code: number | undefined, reason: string | undefined): boolean {
	return code === 1008 && /inactivity/i.test(reason ?? '');
}

/**
 * The failure a close frame reports, or undefined for a close that is not one. 1007 (invalid argument) is a
 * setup the server refused, for example a bad language code; 1008 is a policy close, a failure unless it is
 * the inactivity close (geminiInactivityClose); 1011 (internal error) and 1013 (try again later) are server
 * failures.
 */
export function geminiCloseFailure(code: number | undefined, reason: string | undefined): string | undefined {
	const text = reason || 'no reason';
	if (code === 1007) return `Gemini refused the session (close 1007): ${text}`;
	// An unknown model is refused this way, before setupComplete (measured): "models/<name> is not found ...".
	// Each reopen fails the same way (paced by the backoff), so the message names the setting to fix.
	if (code === 1008 && /not found|not supported/i.test(text)) {
		return `Gemini does not know the model (check GEMINI_TRANSLATION_MODEL) (close 1008): ${text}`;
	}
	if (code === 1008 && !geminiInactivityClose(code, reason)) return `Gemini closed the session (close 1008): ${text}`;
	// Server errors and overload (internal error, try again later).
	if (code === 1011 || code === 1013) return `Gemini closed the session (close ${code}): ${text}`;
	return undefined;
}
