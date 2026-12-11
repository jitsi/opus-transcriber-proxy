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

// The Worker TranslationRuntime: how the Worker variables map to the translation config.

import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../worker/opusWasmSource', () => ({ registerWorkerOpusWasm: () => {} }));
vi.mock('../../../src/OpusDecoder/OpusDecoderWasm', () => ({ OpusDecoderWasm: class {} }));
vi.mock('../../../src/OpusEncoder/OpusEncoderWasm', () => ({ OpusEncoderWasm: class {} }));

import { createWorkerTranslationRuntime } from '../../../worker/translationRuntime';

const config = (env: Record<string, string>) => createWorkerTranslationRuntime(env as any).config;

describe('createWorkerTranslationRuntime', () => {
	it('maps the GEMINI_TRANSLATION_* variables', () => {
		expect(
			config({
				TRANSLATION_PROVIDER: 'gemini',
				GEMINI_TRANSLATION_API_KEY: 'g-key',
				GEMINI_TRANSLATION_MODEL: 'gemini-x',
				GEMINI_TRANSLATION_VOICE: 'Kore',
				GEMINI_TRANSLATION_ECHO_TARGET_LANGUAGE: 'true',
			}),
		).toMatchObject({
			provider: 'gemini',
			geminiApiKey: 'g-key',
			geminiTranslationModel: 'gemini-x',
			geminiVoice: 'Kore',
			geminiEchoTargetLanguage: true,
		});
	});

	it('takes GEMINI_TRANSLATION_API_KEY over GEMINI_API_KEY, and falls back to it', () => {
		expect(config({ GEMINI_TRANSLATION_API_KEY: 'translate', GEMINI_API_KEY: 'shared' }).geminiApiKey).toBe('translate');
		expect(config({ GEMINI_API_KEY: 'shared' }).geminiApiKey).toBe('shared');
		expect(config({}).geminiApiKey).toBe('');
	});

	it('leaves model, voice and echo unset by default', () => {
		const c = config({ GEMINI_API_KEY: 'g', GEMINI_TRANSLATION_ECHO_TARGET_LANGUAGE: 'yes' });
		expect(c.geminiTranslationModel).toBeUndefined();
		expect(c.geminiVoice).toBeUndefined();
		// Only the exact string "true" turns the echo on.
		expect(c.geminiEchoTargetLanguage).toBe(false);
	});
});
