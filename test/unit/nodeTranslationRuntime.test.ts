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

/**
 * The Node translation runtime reads its settings from the environment: a dropped line here would leave a
 * variable documented but inert, which no proxy test (they build the config by hand) would notice.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

describe('createNodeTranslationRuntime', () => {
	beforeEach(() => vi.resetModules());
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	it('parses XAI_TRANSLATION_VOICES into the runtime config, deduplicated', async () => {
		vi.stubEnv('XAI_API_KEY', 'k');
		vi.stubEnv('XAI_TRANSLATION_VOICES', 'ara, rex,ara');
		const { createNodeTranslationRuntime } = await import('../../src/translate/nodeRuntime');
		expect(createNodeTranslationRuntime().config.xaiVoices).toEqual(['ara', 'rex']);
	});

	it('leaves xaiVoices unset when the variable is unset or names nothing', async () => {
		vi.stubEnv('XAI_API_KEY', 'k');
		vi.stubEnv('XAI_TRANSLATION_VOICES', ' , ');
		const { createNodeTranslationRuntime } = await import('../../src/translate/nodeRuntime');
		expect(createNodeTranslationRuntime().config.xaiVoices).toBeUndefined();
	});

	it('leaves paceLeadMs unset when TRANSLATION_PACE_LEAD_MS is unset or refused, so the connection goes by the stream', async () => {
		const { createNodeTranslationRuntime } = await import('../../src/translate/nodeRuntime');
		expect(createNodeTranslationRuntime().config.paceLeadMs).toBeUndefined();
		vi.stubEnv('TRANSLATION_PACE_LEAD_MS', 'abc');
		expect(createNodeTranslationRuntime().config.paceLeadMs).toBeUndefined();
	});

	it('takes a set TRANSLATION_PACE_LEAD_MS', async () => {
		vi.stubEnv('TRANSLATION_PACE_LEAD_MS', '600');
		const { createNodeTranslationRuntime } = await import('../../src/translate/nodeRuntime');
		expect(createNodeTranslationRuntime().config.paceLeadMs).toBe(600);
	});

	it('reads the Gemini settings, the key falling back to GEMINI_API_KEY', async () => {
		vi.stubEnv('GEMINI_API_KEY', 'g-key');
		vi.stubEnv('GEMINI_TRANSLATION_API_KEY', '');
		vi.stubEnv('GEMINI_TRANSLATION_MODEL', 'gemini-x');
		vi.stubEnv('GEMINI_TRANSLATION_VOICE', 'Kore');
		vi.stubEnv('GEMINI_TRANSLATION_ECHO_TARGET_LANGUAGE', 'true');
		const { createNodeTranslationRuntime } = await import('../../src/translate/nodeRuntime');
		expect(createNodeTranslationRuntime().config).toMatchObject({
			geminiApiKey: 'g-key',
			geminiTranslationModel: 'gemini-x',
			geminiVoice: 'Kore',
			geminiEchoTargetLanguage: true,
		});
	});

	it('sends a provider API key in its header, not in the URL, and reads binary frames as ArrayBuffer', async () => {
		const opened: Array<{ url: string; init: unknown; socket: { binaryType?: string } }> = [];
		vi.stubGlobal(
			'WebSocket',
			class {
				binaryType = 'blob';
				constructor(url: string, init: unknown) {
					opened.push({ url, init, socket: this });
				}
			},
		);
		const { createNodeTranslationRuntime } = await import('../../src/translate/nodeRuntime');
		const runtime = createNodeTranslationRuntime();
		runtime.createOutboundWebSocket('wss://example.com/ws/Service.Bidi', {
			protocols: [],
			bearerToken: 'ignored',
			apiKey: { header: 'x-goog-api-key', value: 'g-key' },
		});
		expect(opened[0].url).toBe('wss://example.com/ws/Service.Bidi');
		expect(opened[0].init).toEqual({ protocols: [], headers: { 'x-goog-api-key': 'g-key' } });
		expect(opened[0].socket.binaryType).toBe('arraybuffer');

		runtime.createOutboundWebSocket('wss://api.x.ai/rt', { protocols: [], bearerToken: 'x', authSubprotocolPrefix: 'xai-insecure-api-key.' });
		expect(opened[1].url).toBe('wss://api.x.ai/rt');
		expect(opened[1].init).toEqual(['xai-insecure-api-key.x']);
	});
});
