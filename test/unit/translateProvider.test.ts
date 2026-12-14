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

import { describe, it, expect, vi } from 'vitest';
import {
	getTranslationProvider,
	isTranslationProviderAvailable,
	normalizeTargetLanguage,
	resolveConfiguredTranslationProvider,
	resolveTranslationProvider,
	XAI_DEFAULT_IDLE_CLOSE_MS,
	XAI_TRANSLATIONS_ENDPOINT,
} from '../../src/translate/provider';
import {
	GEMINI_DEFAULT_IDLE_CLOSE_MS,
	GEMINI_TARGET_LANGUAGES,
	GEMINI_TRANSLATION_ENDPOINT,
} from '../../src/translate/geminiProvider';
import type { TranslationRuntimeConfig } from '../../src/translate/runtime';
import { markVoiceRefused, resetRefusedVoices } from '../../src/translate/voices';

const base: TranslationRuntimeConfig = {
	openaiApiKey: 'oa-key',
	translationModel: 'gpt-realtime-translate',
	emitTranscripts: true,
	debug: false,
};

describe('translation provider resolution', () => {
	it('defaults to openai and requires its key', () => {
		expect(resolveTranslationProvider(undefined, base)).toEqual({ provider: 'openai' });
		expect(resolveTranslationProvider(undefined, { ...base, openaiApiKey: '' }).error).toMatch(/openai.*not available/);
	});

	it('honours the deployment default and a per-connection override, case-insensitively', () => {
		const cfg = { ...base, provider: 'xai' as const, xaiApiKey: 'x-key' };
		expect(resolveTranslationProvider(undefined, cfg)).toEqual({ provider: 'xai' });
		expect(resolveTranslationProvider('OpenAI', cfg)).toEqual({ provider: 'openai' });
		expect(resolveTranslationProvider('XAI', base).error).toMatch(/xai.*not available/);
	});

	it('rejects an unknown provider by name as a client error, a missing key as a deployment one', () => {
		const invalid = resolveTranslationProvider('deepgram', base);
		expect(invalid.error).toMatch(/Invalid translation provider: deepgram/);
		expect(invalid.kind).toBe('invalid');
		expect(resolveTranslationProvider('xai', base).kind).toBe('unavailable');
	});

	it('availability follows the per-provider key', () => {
		expect(isTranslationProviderAvailable('xai', base)).toBe(false);
		expect(isTranslationProviderAvailable('xai', { ...base, xaiApiKey: 'k' })).toBe(true);
		expect(isTranslationProviderAvailable('openai', { ...base, openaiApiKey: '' })).toBe(false);
		expect(isTranslationProviderAvailable('gemini', base)).toBe(false);
		expect(isTranslationProviderAvailable('gemini', { ...base, geminiApiKey: 'g' })).toBe(true);
	});

	it('resolves gemini by name when its key is set', () => {
		expect(resolveTranslationProvider('Gemini', { ...base, geminiApiKey: 'g' })).toEqual({ provider: 'gemini' });
		expect(resolveTranslationProvider('gemini', base).kind).toBe('unavailable');
	});
});

describe('translation provider specs', () => {
	it('openai: model in the query, realtime subprotocol, configure-on-open, no server finals', () => {
		const p = getTranslationProvider('openai', base);
		expect(p.url).toBe('wss://api.openai.com/v1/realtime/translations?model=gpt-realtime-translate');
		expect(p.protocols).toEqual(['realtime']);
		expect(p.auth).toEqual({ kind: 'bearer', subprotocolPrefix: 'openai-insecure-api-key.' });
		expect(p.handshake).toBe('open');
		expect(p.serverTranscriptFinals).toBe(false);
		expect(p.defaultIdleCloseMs).toBe(0);
		expect(p.buildConfigureMessage('es')).toEqual({ type: 'session.update', session: { audio: { output: { language: 'es' } } } });
	});

	it('xai: fixed endpoint, no subprotocol, session handshake, server finals, idle close, PCM 24 kHz both ways', () => {
		const p = getTranslationProvider('xai', { ...base, xaiApiKey: 'x-key' });
		expect(p.url).toBe(XAI_TRANSLATIONS_ENDPOINT);
		expect(p.apiKey).toBe('x-key');
		expect(p.protocols).toEqual([]);
		expect(p.auth).toEqual({ kind: 'bearer', subprotocolPrefix: 'xai-insecure-api-key.' });
		expect(p.handshake).toBe('session');
		expect(p.serverTranscriptFinals).toBe(true);
		expect(p.defaultIdleCloseMs).toBe(XAI_DEFAULT_IDLE_CLOSE_MS);
		expect(p.buildConfigureMessage('nl')).toEqual({
			type: 'session.update',
			session: {
				audio: {
					input: { transcription: false, format: { type: 'audio/pcm', rate: 24000 } },
					output: { language: 'nl', format: { type: 'audio/pcm', rate: 24000 } },
				},
			},
		});
	});

	it('xai: URL override and voice are applied when configured', () => {
		const p = getTranslationProvider('xai', { ...base, xaiApiKey: 'k', xaiTranslationUrl: 'wss://proxy.test/rt', xaiVoice: 'Ara' });
		expect(p.url).toBe('wss://proxy.test/rt');
		expect((p.buildConfigureMessage('es') as any).session.audio.output.voice).toBe('Ara');
	});

	it('xai: a voice given per direction wins over the configured one; none configured, none sent', () => {
		const configured = getTranslationProvider('xai', { ...base, xaiApiKey: 'k', xaiVoice: 'Ara' });
		expect((configured.buildConfigureMessage('es', 'rex') as any).session.audio.output.voice).toBe('rex');
		const unconfigured = getTranslationProvider('xai', { ...base, xaiApiKey: 'k' });
		expect((unconfigured.buildConfigureMessage('es', 'rex') as any).session.audio.output.voice).toBe('rex');
		expect((unconfigured.buildConfigureMessage('es') as any).session.audio.output).not.toHaveProperty('voice');
	});

	it('xai: a refused configured voice is left out, so the provider default speaks', () => {
		markVoiceRefused('Ara');
		try {
			const p = getTranslationProvider('xai', { ...base, xaiApiKey: 'k', xaiVoice: 'Ara' });
			expect((p.buildConfigureMessage('es') as any).session.audio.output).not.toHaveProperty('voice');
			expect((p.buildConfigureMessage('es', 'rex') as any).session.audio.output.voice).toBe('rex');
		} finally {
			resetRefusedVoices();
		}
	});

	it('openai: ignores a voice, its session takes none', () => {
		const p = getTranslationProvider('openai', base);
		expect(p.buildConfigureMessage('es', 'rex')).toEqual(p.buildConfigureMessage('es'));
	});

	it('gemini: Live API endpoint, key by header or query (never bearer), setup handshake, no server finals, idle close', () => {
		const p = getTranslationProvider('gemini', { ...base, geminiApiKey: 'g-key' });
		expect(p.url).toBe(GEMINI_TRANSLATION_ENDPOINT);
		expect(p.url).not.toMatch(/key=/);
		expect(p.apiKey).toBe('g-key');
		expect(p.auth).toEqual({ kind: 'header', header: 'x-goog-api-key' });
		expect(p.protocols).toEqual([]);
		expect(p.handshake).toBe('setup');
		expect(p.serverTranscriptFinals).toBe(false);
		expect(p.defaultIdleCloseMs).toBe(GEMINI_DEFAULT_IDLE_CLOSE_MS);
		expect(p.takesVoice).toBe(false);
		expect(p.buildConfigureMessage('es')).toEqual({
			setup: {
				model: 'models/gemini-4-live-translate',
				outputAudioTranscription: {},
				generationConfig: { responseModalities: ['AUDIO'], translationConfig: { targetLanguageCode: 'es' } },
			},
		});
		expect(p.buildAudioMessage('AAAA')).toEqual({ realtimeInput: { audio: { data: 'AAAA', mimeType: 'audio/pcm;rate=24000' } } });
	});

	it('gemini: model, voice and echo are applied when configured; a per-source voice is ignored', () => {
		const p = getTranslationProvider('gemini', {
			...base,
			geminiApiKey: 'g',
			geminiTranslationModel: 'models/gemini-x',
			geminiVoice: 'Kore',
			geminiEchoTargetLanguage: true,
		});
		const setup = (p.buildConfigureMessage('pt-BR', 'rex') as any).setup;
		expect(setup.model).toBe('models/gemini-x');
		expect(setup.generationConfig.translationConfig).toEqual({ targetLanguageCode: 'pt-BR', echoTargetLanguage: true });
		expect(setup.generationConfig.speechConfig).toEqual({ voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } });
	});
});

describe('provider message parsing', () => {
	it('session.* (openai, xai): handshake, audio, transcript, error and the rest', () => {
		const xai = getTranslationProvider('xai', { ...base, xaiApiKey: 'k' });
		const openai = getTranslationProvider('openai', base);
		expect(xai.parseMessage({ type: 'session.created', session: { id: 's' } })).toEqual([{ kind: 'configure', detail: '{"id":"s"}' }]);
		expect(xai.parseMessage({ type: 'session.updated' })).toEqual([{ kind: 'ready', detail: '{}' }]);
		expect(xai.parseMessage({ type: 'session.output_audio.delta', delta: 'AAAA' })).toEqual([{ kind: 'audio', pcm: 'AAAA' }]);
		expect(xai.parseMessage({ type: 'session.output_audio.delta', delta: '' })).toEqual([]);
		expect(xai.parseMessage({ type: 'session.output_transcript.delta', delta: ' hola' })).toEqual([{ kind: 'transcriptDelta', text: ' hola' }]);
		expect(xai.parseMessage({ type: 'session.output_transcript.updated', text: 'hola', segment_id: 'seg_1' })).toEqual([
			{ kind: 'transcriptFinal', text: 'hola', segment: 'seg_1' },
		]);
		// OpenAI has no server finals: the event is only logged.
		expect(openai.parseMessage({ type: 'session.output_transcript.updated', text: 'hola' })).toEqual([
			{ kind: 'other', label: 'session.output_transcript.updated' },
		]);
		const error = { type: 'error', error: { message: "Voice 'x' not found" } };
		expect(xai.parseMessage(error)).toEqual([{ kind: 'error', frame: error, message: "Voice 'x' not found" }]);
		expect(openai.parseMessage(null)).toEqual([{ kind: 'other', label: 'non-object/typeless message' }]);
		expect(openai.parseMessage({ no: 'type' })).toEqual([{ kind: 'other', label: 'non-object/typeless message' }]);
		expect(openai.closeFailure(1007, 'x')).toBeUndefined();
		expect(openai.inactivityClose(1008, 'client inactivity')).toBe(false);
	});

	it('gemini: setupComplete, audio parts, transcript fragments, goAway and the unused messages', () => {
		const p = getTranslationProvider('gemini', { ...base, geminiApiKey: 'g' });
		expect(p.parseMessage({ setupComplete: {} })).toEqual([{ kind: 'ready' }]);
		expect(
			p.parseMessage({
				serverContent: {
					modelTurn: {
						parts: [
							{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } },
							{ inlineData: { data: 'BBBB' } },
							{ inlineData: { mimeType: 'audio/pcm;rate=16000', data: 'CCCC' } },
							{ text: 'not audio' },
						],
					},
				},
			}),
		).toEqual([
			{ kind: 'audio', pcm: 'AAAA' },
			{ kind: 'audio', pcm: 'BBBB' },
			// Audio the encoder cannot take fails the direction; the parts after it are not read.
			{
				kind: 'error',
				frame: { error: { code: 'unsupported_audio_format', message: 'audio/pcm;rate=16000' } },
				message: 'Gemini sent audio in an unsupported format: audio/pcm;rate=16000',
				errorType: 'audio_format',
			},
		]);
		// An empty audio part is skipped.
		expect(p.parseMessage({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: '' } }] } } })).toEqual([
			{ kind: 'other', label: 'serverContent' },
		]);
		// Several events in one message, in order.
		expect(
			p.parseMessage({
				setupComplete: {},
				serverContent: { modelTurn: { parts: [{ inlineData: { data: 'AAAA' } }] }, outputTranscription: { text: ' hola' } },
				goAway: { timeLeft: '10s' },
			}),
		).toEqual([
			{ kind: 'ready' },
			{ kind: 'audio', pcm: 'AAAA' },
			{ kind: 'transcriptDelta', text: ' hola' },
			{ kind: 'goAway', timeLeftMs: 10_000, timeLeftRaw: '10s' },
		]);
		expect(p.parseMessage({ serverContent: { outputTranscription: { text: ' Hoy revisaremos', languageCode: 'es' } } })).toEqual([
			{ kind: 'transcriptDelta', text: ' Hoy revisaremos' },
		]);
		// An empty fragment, the source transcript and the per-second bookkeeping are not used.
		expect(p.parseMessage({ serverContent: { outputTranscription: { languageCode: 'es' } } })).toEqual([{ kind: 'other', label: 'serverContent' }]);
		expect(p.parseMessage({ serverContent: { inputTranscription: { text: 'Good morning' } } })).toEqual([{ kind: 'other', label: 'serverContent' }]);
		expect(p.parseMessage({ serverContent: {}, usageMetadata: { totalTokenCount: 50 } })).toEqual([
			{ kind: 'other', label: 'serverContent,usageMetadata' },
		]);
		expect(p.parseMessage({ sessionResumptionUpdate: { newHandle: 'h', resumable: true } })).toEqual([
			{ kind: 'other', label: 'sessionResumptionUpdate' },
		]);
		expect(p.parseMessage({ goAway: { timeLeft: '49.5s' } })).toEqual([{ kind: 'goAway', timeLeftMs: 49_500, timeLeftRaw: '49.5s' }]);
		expect(p.parseMessage({ goAway: { timeLeft: 'soon' } })).toEqual([{ kind: 'goAway', timeLeftMs: undefined, timeLeftRaw: 'soon' }]);
		expect(p.parseMessage({ goAway: {} })).toEqual([{ kind: 'goAway', timeLeftMs: undefined }]);
		expect(p.parseMessage({ error: { code: 400, message: 'bad' } })).toEqual([
			{ kind: 'error', frame: { error: { code: 400, message: 'bad' } }, message: 'bad' },
		]);
		expect(p.parseMessage(null)).toEqual([{ kind: 'other', label: 'non-object message' }]);
	});

	it('gemini: a refused setup (1007), a policy close other than inactivity and a server error are failures', () => {
		const p = getTranslationProvider('gemini', { ...base, geminiApiKey: 'g' });
		expect(p.closeFailure(1007, 'target_language_code is not a valid BCP-47 language code.')).toMatch(/refused the session \(close 1007\): target_language_code/);
		expect(p.closeFailure(1008, 'quota exceeded')).toMatch(/close 1008/);
		expect(p.closeFailure(1008, 'models/gemini-x is not found for API version v1beta, or is not supported for bidiGenerateContent.')).toMatch(
			/does not know the model \(check GEMINI_TRANSLATION_MODEL\)/,
		);
		expect(p.closeFailure(1008, 'Session closed due to client inactivity.')).toBeUndefined();
		expect(p.closeFailure(1000, '')).toBeUndefined();
		expect(p.closeFailure(1001, '')).toBeUndefined();
		expect(p.closeFailure(1011, 'internal')).toMatch(/close 1011\): internal/);
		expect(p.closeFailure(1013, '')).toMatch(/close 1013\): no reason/);
		expect(p.inactivityClose(1008, 'Session closed due to client inactivity.')).toBe(true);
		expect(p.inactivityClose(1008, 'quota exceeded')).toBe(false);
		expect(p.inactivityClose(1000, 'inactivity')).toBe(false);
	});

	it('openai: an error frame is an error event; a session.created after open is only a configure event', () => {
		const openai = getTranslationProvider('openai', base);
		const error = { type: 'error', error: { type: 'invalid_request_error', message: 'bad' } };
		expect(openai.parseMessage(error)).toEqual([{ kind: 'error', frame: error, message: 'bad' }]);
		expect(openai.parseMessage({ type: 'session.created', session: {} })).toEqual([{ kind: 'configure', detail: '{}' }]);
		expect(openai.parseMessage({ type: 'session.updated' })).toEqual([{ kind: 'ready', detail: '{}' }]);
	});
});

describe('normalizeTargetLanguage', () => {
	it('openai: accepts its list and English names, rejects the rest', () => {
		expect(normalizeTargetLanguage('ES')).toBe('es');
		expect(normalizeTargetLanguage('Spanish', 'openai')).toBe('es');
		expect(() => normalizeTargetLanguage('nl', 'openai')).toThrow(/Unsupported target language "nl"/);
		expect(() => normalizeTargetLanguage('dutch', 'openai')).toThrow(/Unsupported/);
	});

	it('xai: accepts any BCP-47-shaped tag and English names, rejects free text', () => {
		expect(normalizeTargetLanguage('nl', 'xai')).toBe('nl');
		// The primary subtag is lowercased; region/script subtags keep the caller's case.
		expect(normalizeTargetLanguage('ZH-CN', 'xai')).toBe('zh-CN');
		expect(normalizeTargetLanguage(' zh-Hant ', 'xai')).toBe('zh-Hant');
		expect(normalizeTargetLanguage('Dutch', 'xai')).toBe('nl');
		expect(normalizeTargetLanguage('ceb', 'xai')).toBe('ceb');
		expect(() => normalizeTargetLanguage('', 'xai')).toThrow(/Unsupported/);
		expect(() => normalizeTargetLanguage('klingon please', 'xai')).toThrow(/BCP-47/);
	});

	it('gemini: accepts its list case-insensitively, aliases, regional tags and English names, rejects the rest', () => {
		for (const code of GEMINI_TARGET_LANGUAGES) expect(normalizeTargetLanguage(code, 'gemini')).toBe(code);
		expect(GEMINI_TARGET_LANGUAGES).toHaveLength(79); // 78 languages, Norwegian under two codes
		expect(normalizeTargetLanguage('ZH-hant', 'gemini')).toBe('zh-Hant');
		expect(normalizeTargetLanguage('pt-pt', 'gemini')).toBe('pt-PT');
		expect(normalizeTargetLanguage('zh', 'gemini')).toBe('zh-Hans');
		expect(normalizeTargetLanguage('zh-TW', 'gemini')).toBe('zh-Hant');
		expect(normalizeTargetLanguage('pt', 'gemini')).toBe('pt-BR');
		expect(normalizeTargetLanguage('es-MX', 'gemini')).toBe('es');
		// The longest listed prefix or alias wins.
		expect(normalizeTargetLanguage('zh-Hans-CN', 'gemini')).toBe('zh-Hans');
		expect(normalizeTargetLanguage('zh-Hant-TW', 'gemini')).toBe('zh-Hant');
		expect(normalizeTargetLanguage('iw-IL', 'gemini')).toBe('he');
		expect(normalizeTargetLanguage('tl-PH', 'gemini')).toBe('fil');
		expect(normalizeTargetLanguage('pt-AO', 'gemini')).toBe('pt-PT');
		expect(normalizeTargetLanguage('pt-BR-x-test', 'gemini')).toBe('pt-BR');
		expect(normalizeTargetLanguage('Spanish', 'gemini')).toBe('es');
		expect(normalizeTargetLanguage('chinese', 'gemini')).toBe('zh-Hans');
		expect(() => normalizeTargetLanguage('ceb', 'gemini')).toThrow(/Unsupported target language "ceb"/);
		expect(() => normalizeTargetLanguage('xx-YY', 'gemini')).toThrow(/Unsupported/);
		expect(() => normalizeTargetLanguage('', 'gemini')).toThrow(/Unsupported/);
	});

	it('does not treat prototype properties as language names', () => {
		// `__proto__` and `constructor` are truthy lookups on a plain object; they must not come back as a "language".
		for (const name of ['__proto__', 'constructor', 'toString']) {
			expect(() => normalizeTargetLanguage(name, 'openai')).toThrow(/Unsupported/);
			expect(() => normalizeTargetLanguage(name, 'gemini')).toThrow(/Unsupported/);
			if (name === 'toString') continue; // a valid BCP-47-shaped tag for xAI, sent as given
			expect(() => normalizeTargetLanguage(name, 'xai')).toThrow(/Unsupported/);
		}
	});
});

describe('resolveConfiguredTranslationProvider', () => {
	it('defaults to openai when unset, accepts a known provider case-insensitively', () => {
		const warn = vi.fn();
		expect(resolveConfiguredTranslationProvider(undefined, warn)).toBe('openai');
		expect(resolveConfiguredTranslationProvider('', warn)).toBe('openai');
		expect(resolveConfiguredTranslationProvider('XAI', warn)).toBe('xai');
		expect(resolveConfiguredTranslationProvider(' Gemini ', warn)).toBe('gemini');
		expect(warn).not.toHaveBeenCalled();
	});

	it('falls back to openai on an unknown value and warns once per process', () => {
		const warn = vi.fn();
		expect(resolveConfiguredTranslationProvider('deepgram', warn)).toBe('openai');
		expect(resolveConfiguredTranslationProvider('deepgram', warn)).toBe('openai');
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toMatch(/TRANSLATION_PROVIDER=deepgram.*openai, xai/);
	});
});
