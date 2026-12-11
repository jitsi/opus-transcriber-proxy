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
	});
});

describe('translation provider specs', () => {
	it('openai: model in the query, realtime subprotocol, configure-on-open, no server finals', () => {
		const p = getTranslationProvider('openai', base);
		expect(p.url).toBe('wss://api.openai.com/v1/realtime/translations?model=gpt-realtime-translate');
		expect(p.protocols).toEqual(['realtime']);
		expect(p.authSubprotocolPrefix).toBe('openai-insecure-api-key.');
		expect(p.handshake).toBe('open');
		expect(p.serverTranscriptFinals).toBe(false);
		expect(p.defaultIdleCloseMs).toBe(0);
		expect(p.defaultPaceLeadMs).toBe(1000);
		expect(p.continuousOutput).toBe(true);
		expect(p.buildSessionUpdate('es')).toEqual({ type: 'session.update', session: { audio: { output: { language: 'es' } } } });
	});

	it('xai: fixed endpoint, no subprotocol, session handshake, server finals, idle close, PCM 24 kHz both ways', () => {
		const p = getTranslationProvider('xai', { ...base, xaiApiKey: 'x-key' });
		expect(p.url).toBe(XAI_TRANSLATIONS_ENDPOINT);
		expect(p.apiKey).toBe('x-key');
		expect(p.protocols).toEqual([]);
		expect(p.authSubprotocolPrefix).toBe('xai-insecure-api-key.');
		expect(p.handshake).toBe('session');
		expect(p.serverTranscriptFinals).toBe(true);
		expect(p.defaultIdleCloseMs).toBe(XAI_DEFAULT_IDLE_CLOSE_MS);
		expect(p.defaultPaceLeadMs).toBe(200);
		expect(p.continuousOutput).toBe(false);
		expect(p.buildSessionUpdate('nl')).toEqual({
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
		expect((p.buildSessionUpdate('es') as any).session.audio.output.voice).toBe('Ara');
	});

	it('xai: a voice given per direction wins over the configured one; none configured, none sent', () => {
		const configured = getTranslationProvider('xai', { ...base, xaiApiKey: 'k', xaiVoice: 'Ara' });
		expect((configured.buildSessionUpdate('es', 'rex') as any).session.audio.output.voice).toBe('rex');
		const unconfigured = getTranslationProvider('xai', { ...base, xaiApiKey: 'k' });
		expect((unconfigured.buildSessionUpdate('es', 'rex') as any).session.audio.output.voice).toBe('rex');
		expect((unconfigured.buildSessionUpdate('es') as any).session.audio.output).not.toHaveProperty('voice');
	});

	it('xai: a refused configured voice is left out, so the provider default speaks', () => {
		markVoiceRefused('Ara');
		try {
			const p = getTranslationProvider('xai', { ...base, xaiApiKey: 'k', xaiVoice: 'Ara' });
			expect((p.buildSessionUpdate('es') as any).session.audio.output).not.toHaveProperty('voice');
			expect((p.buildSessionUpdate('es', 'rex') as any).session.audio.output.voice).toBe('rex');
		} finally {
			resetRefusedVoices();
		}
	});

	it('openai: ignores a voice, its session takes none', () => {
		const p = getTranslationProvider('openai', base);
		expect(p.buildSessionUpdate('es', 'rex')).toEqual(p.buildSessionUpdate('es'));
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

	it('does not treat prototype properties as language names', () => {
		// `__proto__` and `constructor` are truthy lookups on a plain object; they must not come back as a "language".
		for (const name of ['__proto__', 'constructor', 'toString']) {
			expect(() => normalizeTargetLanguage(name, 'openai')).toThrow(/Unsupported/);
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
