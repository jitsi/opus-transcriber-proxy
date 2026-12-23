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
 * Tests for config module
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock dotenv to prevent loading actual .env file
vi.mock('dotenv', () => ({
	default: {
		config: vi.fn(),
	},
}));

describe('config', () => {
	// Save original env vars
	const originalEnv = { ...process.env };

	// Reset modules and env between tests to get fresh config
	beforeEach(async () => {
		vi.resetModules();
		vi.unstubAllEnvs();

		// Clear all env vars related to our config
		delete process.env.OPENAI_API_KEY;
		delete process.env.GEMINI_API_KEY;
		delete process.env.DEEPGRAM_API_KEY;
		delete process.env.ENABLE_DUMMY_PROVIDER;
		delete process.env.BROADCAST_TRANSCRIPTS;
		delete process.env.DEBUG;
		delete process.env.PORT;
		delete process.env.FORCE_COMMIT_TIMEOUT;
		delete process.env.PROVIDERS_PRIORITY;
		delete process.env.OPENAI_MODEL;
		delete process.env.OPENAI_TRANSCRIPTION_PROMPT;
		delete process.env.OPENAI_TURN_DETECTION;
		delete process.env.DEEPGRAM_MODEL;
		delete process.env.DEEPGRAM_LANGUAGE;
		delete process.env.DEEPGRAM_ENCODING;
		delete process.env.DEEPGRAM_PUNCTUATE;
		delete process.env.DEEPGRAM_DIARIZE;
		delete process.env.GEMINI_MODEL;
		delete process.env.GEMINI_LANGUAGE_CODES;
		delete process.env.GEMINI_CUSTOM_VOCABULARY;
		delete process.env.GEMINI_ROTATE_AFTER_MS;
		delete process.env.GEMINI_TRANSCRIPTION_PROMPT;
		delete process.env.ENABLE_AGENT;
		delete process.env.AGENT_PROVISIONING_URL;
		delete process.env.AGENT_PROVISIONING_ROUTING;
		delete process.env.AGENT_DENIED_HOSTS;
		delete process.env.AGENT_ALLOWED_PORTS;
		delete process.env.AGENT_DIAL_TIMEOUT_MS;
	});

	// Restore original env after all tests
	afterEach(() => {
		process.env = { ...originalEnv };
	});

	describe('OpenAI text translation model defaults', () => {
		beforeEach(() => {
			vi.stubEnv('TEXT_TRANSLATION_OPENAI_URL', undefined);
			vi.stubEnv('TEXT_TRANSLATION_OPENAI_MODEL', undefined);
			vi.stubEnv('TEXT_TRANSLATION_REASONING_EFFORT', undefined);
			vi.stubEnv('TEXT_TRANSLATION_OPENAI_API_KEY', 'test-key');
		});

		afterEach(() => {
			vi.unstubAllGlobals();
		});

		const directUrl = 'https://api.openai.com/v1/chat/completions';
		const gatewayUrl = 'https://provider.example/v1/chat/completions';
		it.each([
			{
				name: 'the first-party default',
				url: undefined,
				model: undefined,
				effort: undefined,
				expectedUrl: directUrl,
				expectedModel: 'gpt-6-luna',
				expectedEffort: 'none',
			},
			{
				name: 'an explicit pin',
				url: undefined,
				model: 'gpt-4o-mini',
				effort: undefined,
				expectedUrl: directUrl,
				expectedModel: 'gpt-4o-mini',
				expectedEffort: undefined,
			},
			{
				name: 'a custom endpoint',
				url: gatewayUrl,
				model: undefined,
				effort: undefined,
				expectedUrl: gatewayUrl,
				expectedModel: 'gpt-4o-mini',
				expectedEffort: undefined,
			},
			{
				name: 'explicit tuning',
				url: undefined,
				model: undefined,
				effort: 'low',
				expectedUrl: directUrl,
				expectedModel: 'gpt-6-luna',
				expectedEffort: 'low',
			},
			{
				name: 'a custom model on a custom endpoint',
				url: gatewayUrl,
				model: 'custom-model',
				effort: undefined,
				expectedUrl: gatewayUrl,
				expectedModel: 'custom-model',
				expectedEffort: undefined,
			},
		])('uses the expected request for $name', async ({ url, model, effort, expectedUrl, expectedModel, expectedEffort }) => {
			vi.stubEnv('TEXT_TRANSLATION_OPENAI_URL', url);
			vi.stubEnv('TEXT_TRANSLATION_OPENAI_MODEL', model);
			vi.stubEnv('TEXT_TRANSLATION_REASONING_EFFORT', effort);
			const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: 'bonjour' } }] })));
			vi.stubGlobal('fetch', fetch);

			const { createTextTranslator } = await import('../../src/textTranslate/factory');
			await expect(
				createTextTranslator('openai').translate({
					turn: { speaker: 'Speaker 1', text: 'hello' },
					targetLanguage: 'fr',
					history: [],
				}),
			).resolves.toBe('bonjour');

			expect(fetch).toHaveBeenCalledTimes(1);
			expect(fetch.mock.calls[0][0]).toBe(expectedUrl);
			const payload = JSON.parse(fetch.mock.calls[0][1].body);
			expect(payload.model).toBe(expectedModel);
			if (expectedEffort === undefined) {
				expect(payload).not.toHaveProperty('reasoning_effort');
			} else {
				expect(payload.reasoning_effort).toBe(expectedEffort);
			}
		});
	});

	describe('Environment Variable Parsing', () => {
		it('should parse integer values with defaults', async () => {
			vi.stubEnv('PORT', '3000');
			vi.stubEnv('FORCE_COMMIT_TIMEOUT', '5');

			const { config } = await import('../../src/config');

			expect(config.server.port).toBe(3000);
			expect(config.forceCommitTimeout).toBe(5);
		});

		it('should use defaults for missing integer values', async () => {
			const { config } = await import('../../src/config');

			expect(config.server.port).toBe(8080); // Default
			expect(config.forceCommitTimeout).toBe(2); // Default
		});

		it('should use defaults for invalid integer values', async () => {
			vi.stubEnv('PORT', 'invalid');
			vi.stubEnv('FORCE_COMMIT_TIMEOUT', 'not-a-number');

			const { config } = await import('../../src/config');

			expect(config.server.port).toBe(8080); // Default
			expect(config.forceCommitTimeout).toBe(2); // Default
		});

		it('uses the default for a negative AGENT_PACE_LEAD_MS, which the pacer would refuse, and says so', async () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				vi.stubEnv('AGENT_PACE_LEAD_MS', '-200');
				const { config } = await import('../../src/config');
				expect(config.agent.paceLeadMs).toBe(200);
				expect(warn.mock.calls.flat().join('\n')).toMatch(/AGENT_PACE_LEAD_MS=-200 is negative/);
			} finally {
				warn.mockRestore();
			}
		});

		it('raises an AGENT_PACE_LEAD_MS under one frame to one frame, as the translation lead is', async () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				vi.stubEnv('AGENT_PACE_LEAD_MS', '5');
				const { config } = await import('../../src/config');
				expect(config.agent.paceLeadMs).toBe(20);
			} finally {
				warn.mockRestore();
			}
		});

		it('reads the mix options this deployment sets, and only those', async () => {
			vi.stubEnv('AGENT_MIX_BUFFER_MS', '80');
			vi.stubEnv('AGENT_MIX_GAIN', 'average');
			const { config } = await import('../../src/config');
			expect(config.agent.mix).toEqual({ bufferMs: 80, gain: 'average' });
		});

		it('leaves out a mix option it cannot use, and says so', async () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				vi.stubEnv('AGENT_MIX_FRAME_MS', '25');
				const { config } = await import('../../src/config');
				expect(config.agent.mix).toEqual({});
				expect(warn.mock.calls.flat().join('\n')).toMatch(/AGENT_MIX_FRAME_MS=25 is not usable/);
			} finally {
				warn.mockRestore();
			}
		});

		it('keeps a zero AGENT_PACE_LEAD_MS, which the pacer raises to one frame', async () => {
			vi.stubEnv('AGENT_PACE_LEAD_MS', '0');
			const { config } = await import('../../src/config');
			expect(config.agent.paceLeadMs).toBe(0);
		});

		it('should parse boolean flags correctly', async () => {
			vi.stubEnv('ENABLE_DUMMY_PROVIDER', 'true');
			vi.stubEnv('BROADCAST_TRANSCRIPTS', 'true');
			vi.stubEnv('DEBUG', 'true');

			const { config } = await import('../../src/config');

			expect(config.enableDummyProvider).toBe(true);
			expect(config.broadcastTranscripts).toBe(true);
			expect(config.debug).toBe(true);
		});

		it('should default boolean flags to false', async () => {
			const { config } = await import('../../src/config');

			expect(config.enableDummyProvider).toBe(false);
			expect(config.broadcastTranscripts).toBe(false);
			expect(config.debug).toBe(false);
		});

		it('should parse JSON objects', async () => {
			const turnDetection = {
				type: 'server_vad',
				threshold: 0.7,
				prefix_padding_ms: 500,
				silence_duration_ms: 500,
			};
			vi.stubEnv('OPENAI_TURN_DETECTION', JSON.stringify(turnDetection));

			const { config } = await import('../../src/config');

			expect(config.openai.turnDetection).toEqual(turnDetection);
		});

		it('should use defaults for invalid JSON', async () => {
			vi.stubEnv('OPENAI_TURN_DETECTION', '{invalid json}');

			const { config } = await import('../../src/config');

			// Should use default value
			expect(config.openai.turnDetection).toEqual({
				type: 'server_vad',
				threshold: 0.5,
				prefix_padding_ms: 300,
				silence_duration_ms: 300,
			});
		});

		it('should parse provider priority list', async () => {
			vi.stubEnv('PROVIDERS_PRIORITY', 'deepgram,gemini,openai');

			const { config } = await import('../../src/config');

			expect(config.providersPriority).toEqual(['deepgram', 'gemini', 'openai']);
		});

		it('should trim whitespace from provider priority list', async () => {
			vi.stubEnv('PROVIDERS_PRIORITY', ' openai , deepgram , gemini ');

			const { config } = await import('../../src/config');

			expect(config.providersPriority).toEqual(['openai', 'deepgram', 'gemini']);
		});
	});

	describe('agent provisioning', () => {
		it('keeps an http(s) AGENT_PROVISIONING_URL', async () => {
			process.env.ENABLE_AGENT = 'true';
			process.env.AGENT_PROVISIONING_URL = 'https://signal-api.example/voice-agent';
			const { config, configWarnings } = await import('../../src/config');
			expect(config.agent.provisioningUrl).toBe('https://signal-api.example/voice-agent');
			expect(configWarnings).toEqual([]);
		});

		it('drops an AGENT_PROVISIONING_URL that is not an http(s) URL with a warning while the agent is on, rather than failing to load', async () => {
			for (const bad of ['localhost:5280/voice-agent', 'wss://signal-api.example/voice-agent', 'not a url']) {
				vi.resetModules();
				const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
				process.env.ENABLE_AGENT = 'true';
				process.env.AGENT_PROVISIONING_URL = bad;
				const { config, configWarnings } = await import('../../src/config');
				expect(config.agent.provisioningUrl).toBe('');
				expect(configWarnings).toEqual([expect.stringContaining('AGENT_PROVISIONING_URL')]);
				expect(warn).toHaveBeenCalledWith(configWarnings[0]);
				warn.mockRestore();
			}
		});

		it('leaves AGENT_PROVISIONING_URL unchecked while the agent endpoint is off', async () => {
			process.env.AGENT_PROVISIONING_URL = 'not a url';
			const { config, configWarnings } = await import('../../src/config');
			expect(config.agent.provisioningUrl).toBe('not a url');
			expect(configWarnings).toEqual([]);
		});

		it('falls back to direct routing for an unknown AGENT_PROVISIONING_ROUTING, with a warning', async () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			process.env.AGENT_PROVISIONING_ROUTING = 'nginx';
			const { config, configWarnings } = await import('../../src/config');
			expect(config.agent.provisioningRouting).toBe('direct');
			expect(configWarnings).toEqual([expect.stringContaining('AGENT_PROVISIONING_ROUTING')]);
			warn.mockRestore();
			vi.resetModules();
			process.env.AGENT_PROVISIONING_ROUTING = 'HAProxy';
			expect((await import('../../src/config')).config.agent.provisioningRouting).toBe('haproxy');
		});
	});

	describe('agent dial limits', () => {
		it('limits nothing when the variables are unset or empty, and times the handshake out after 30 s', async () => {
			for (const empty of [undefined, '', ' , ']) {
				vi.resetModules();
				if (empty !== undefined) {
					process.env.AGENT_DENIED_HOSTS = empty;
					process.env.AGENT_ALLOWED_PORTS = empty;
					process.env.AGENT_DIAL_TIMEOUT_MS = empty.replace(',', '');
				}
				const { config, configWarnings } = await import('../../src/config');
				expect(config.agent.deniedHosts).toEqual([]);
				expect(config.agent.allowedPorts).toEqual([]);
				expect(config.agent.dialTimeoutMs).toBe(30000);
				expect(configWarnings).toEqual([]);
			}
		});

		it('reads AGENT_DENIED_HOSTS as it reads AGENT_ALLOWED_HOSTS', async () => {
			process.env.AGENT_DENIED_HOSTS = ' .Example.com, meet.example.org ,';
			process.env.AGENT_ALLOWED_HOSTS = ' .Example.com, meet.example.org ,';
			const { config } = await import('../../src/config');
			expect(config.agent.deniedHosts).toEqual(['.example.com', 'meet.example.org']);
			expect(config.agent.deniedHosts).toEqual(config.agent.allowedHosts);
		});

		it('spells AGENT_DENIED_HOSTS entries the way an endpoint host is compared', async () => {
			process.env.AGENT_DENIED_HOSTS = 'Corp.Example., .b\u00fccher.de, 2001:db8::1, [2001:db8::2], 0x7f.1';
			const { config, configWarnings } = await import('../../src/config');
			expect(config.agent.deniedHosts).toEqual(['corp.example', '.xn--bcher-kva.de', '[2001:db8::1]', '[2001:db8::2]', '127.0.0.1']);
			expect(configWarnings).toEqual([]);
		});

		it('drops an AGENT_DENIED_HOSTS entry that is not a host, which would deny nothing, and says so', async () => {
			process.env.AGENT_DENIED_HOSTS = '*.corp.example, https://corp.example, corp.example:443, 10.0.0.0/8, user@corp.example, ., meet.example.org';
			const { config, configWarnings } = await import('../../src/config');
			expect(config.agent.deniedHosts).toEqual(['meet.example.org']);
			expect(configWarnings).toHaveLength(6);
			for (const warning of configWarnings) {
				expect(warning).toContain('AGENT_DENIED_HOSTS');
			}
		});

		it('reads AGENT_ALLOWED_PORTS as a list of ports', async () => {
			process.env.AGENT_ALLOWED_PORTS = '443, 8443 ,';
			const { config, configWarnings } = await import('../../src/config');
			expect(config.agent.allowedPorts).toEqual([443, 8443]);
			expect(configWarnings).toEqual([]);
		});

		it('drops an AGENT_ALLOWED_PORTS entry that is not a port, with a warning, and keeps the others', async () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			process.env.AGENT_ALLOWED_PORTS = '443,84x3,0,70000,-1';
			const { config, configWarnings } = await import('../../src/config');
			expect(config.agent.allowedPorts).toEqual([443]);
			expect(configWarnings).toEqual([expect.stringMatching(/AGENT_ALLOWED_PORTS.*ignoring it/)]);
			warn.mockRestore();
		});

		it('allows port 443 only, and not every port, when no AGENT_ALLOWED_PORTS entry is a port', async () => {
			for (const bad of ['https', '8443;9443', '0', '65536']) {
				vi.resetModules();
				const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
				process.env.AGENT_ALLOWED_PORTS = bad;
				const { config, configWarnings } = await import('../../src/config');
				expect(config.agent.allowedPorts, bad).toEqual([443]);
				expect(configWarnings).toEqual([expect.stringMatching(/AGENT_ALLOWED_PORTS.*allowing port 443 only/)]);
				warn.mockRestore();
			}
		});

		it('reads AGENT_DIAL_TIMEOUT_MS', async () => {
			process.env.AGENT_DIAL_TIMEOUT_MS = ' 2500 ';
			const { config, configWarnings } = await import('../../src/config');
			expect(config.agent.dialTimeoutMs).toBe(2500);
			expect(configWarnings).toEqual([]);
		});

		it('uses the default for an AGENT_DIAL_TIMEOUT_MS that is not a whole number above 0, which would time nothing out, and says so', async () => {
			for (const bad of ['0', '-5', '10s', '1.5', 'never']) {
				vi.resetModules();
				const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
				process.env.AGENT_DIAL_TIMEOUT_MS = bad;
				const { config, configWarnings } = await import('../../src/config');
				expect(config.agent.dialTimeoutMs, bad).toBe(30000);
				expect(configWarnings).toEqual([expect.stringContaining('AGENT_DIAL_TIMEOUT_MS')]);
				warn.mockRestore();
			}
		});
	});

	describe('gemini', () => {
		it('splits the language codes and the vocabulary, and rotates after 480 s by default', async () => {
			process.env.GEMINI_LANGUAGE_CODES = ' en-US, bg-BG ,';
			process.env.GEMINI_CUSTOM_VOCABULARY = 'Jitsi, jicofo,,';
			const { config, configWarnings } = await import('../../src/config');
			expect(config.gemini.languageCodes).toEqual(['en-US', 'bg-BG']);
			expect(config.gemini.customVocabulary).toEqual(['Jitsi', 'jicofo']);
			expect(config.gemini.rotateAfterMs).toBe(480_000);
			expect(configWarnings).toEqual([]);
		});

		it('keeps the first 1000 vocabulary terms, with one warning', async () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			process.env.GEMINI_CUSTOM_VOCABULARY = Array.from({ length: 1001 }, (_, i) => `term${i}`).join(',');
			const { config, configWarnings } = await import('../../src/config');
			expect(config.gemini.customVocabulary).toHaveLength(1000);
			expect(config.gemini.customVocabulary.at(-1)).toBe('term999');
			expect(configWarnings).toEqual([expect.stringContaining('1001 terms')]);
			warn.mockRestore();
		});

		it('moves GEMINI_ROTATE_AFTER_MS into 60000..500000, keeps 0, and ignores a value that is not a whole number', async () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			const cases: [string, number, boolean][] = [
				['0', 0, false],
				['300000', 300_000, false],
				['8m', 480_000, true],
				['1e6', 480_000, true],
				['-5', 480_000, true],
				['5', 60_000, true],
				['540000', 500_000, true],
				['99999999999', 500_000, true],
			];
			for (const [raw, expected, warns] of cases) {
				vi.resetModules();
				process.env.GEMINI_ROTATE_AFTER_MS = raw;
				const { config, configWarnings } = await import('../../src/config');
				expect(config.gemini.rotateAfterMs, raw).toBe(expected);
				expect(configWarnings.some((w) => w.startsWith('GEMINI_ROTATE_AFTER_MS')), raw).toBe(warns);
			}
			warn.mockRestore();
		});

		it('warns that GEMINI_TRANSCRIPTION_PROMPT is ignored', async () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			process.env.GEMINI_TRANSCRIPTION_PROMPT = 'Transcribe this';
			const { configWarnings } = await import('../../src/config');
			expect(configWarnings).toEqual([expect.stringContaining('GEMINI_TRANSCRIPTION_PROMPT')]);
			warn.mockRestore();
		});
	});

	describe('isProviderAvailable', () => {
		it('should return true for OpenAI when API key is set', async () => {
			vi.stubEnv('OPENAI_API_KEY', 'test-key');

			const { isProviderAvailable } = await import('../../src/config');

			expect(isProviderAvailable('openai')).toBe(true);
		});

		it('should return false for OpenAI when API key is missing', async () => {
			const { isProviderAvailable } = await import('../../src/config');

			expect(isProviderAvailable('openai')).toBe(false);
		});

		it('should return true for Gemini when API key is set', async () => {
			vi.stubEnv('GEMINI_API_KEY', 'test-key');

			const { isProviderAvailable } = await import('../../src/config');

			expect(isProviderAvailable('gemini')).toBe(true);
		});

		it('should return false for Gemini when API key is missing', async () => {
			const { isProviderAvailable } = await import('../../src/config');

			expect(isProviderAvailable('gemini')).toBe(false);
		});

		it('should return true for Deepgram when API key is set', async () => {
			vi.stubEnv('DEEPGRAM_API_KEY', 'test-key');

			const { isProviderAvailable } = await import('../../src/config');

			expect(isProviderAvailable('deepgram')).toBe(true);
		});

		it('should return false for Deepgram when API key is missing', async () => {
			const { isProviderAvailable } = await import('../../src/config');

			expect(isProviderAvailable('deepgram')).toBe(false);
		});

		it('should return true for dummy when explicitly enabled', async () => {
			vi.stubEnv('ENABLE_DUMMY_PROVIDER', 'true');

			const { isProviderAvailable } = await import('../../src/config');

			expect(isProviderAvailable('dummy')).toBe(true);
		});

		it('should return false for dummy when not enabled', async () => {
			const { isProviderAvailable } = await import('../../src/config');

			expect(isProviderAvailable('dummy')).toBe(false);
		});

		it('should return true for openai_custom when explicitly enabled', async () => {
			vi.stubEnv('ENABLE_OPENAI_CUSTOM_PROVIDER', 'true');

			const { isProviderAvailable } = await import('../../src/config');

			expect(isProviderAvailable('openai_custom')).toBe(true);
		});

		it('should return false for openai_custom when not enabled', async () => {
			const { isProviderAvailable } = await import('../../src/config');

			expect(isProviderAvailable('openai_custom')).toBe(false);
		});
	});

	describe('getAvailableProviders', () => {
		it('should return all providers with API keys', async () => {
			vi.stubEnv('OPENAI_API_KEY', 'test-key-1');
			vi.stubEnv('GEMINI_API_KEY', 'test-key-2');
			vi.stubEnv('DEEPGRAM_API_KEY', 'test-key-3');

			const { getAvailableProviders } = await import('../../src/config');

			const available = getAvailableProviders();
			expect(available).toContain('openai');
			expect(available).toContain('gemini');
			expect(available).toContain('deepgram');
			expect(available).not.toContain('dummy'); // Not enabled
		});

		it('should return empty array when no providers available', async () => {
			const { getAvailableProviders } = await import('../../src/config');

			expect(getAvailableProviders()).toEqual([]);
		});

		it('should include openai_custom when enabled', async () => {
			vi.stubEnv('ENABLE_OPENAI_CUSTOM_PROVIDER', 'true');

			const { getAvailableProviders } = await import('../../src/config');

			const available = getAvailableProviders();
			expect(available).toContain('openai_custom');
		});

		it('should include dummy when enabled', async () => {
			vi.stubEnv('ENABLE_DUMMY_PROVIDER', 'true');

			const { getAvailableProviders } = await import('../../src/config');

			const available = getAvailableProviders();
			expect(available).toContain('dummy');
		});
	});

	describe('getDefaultProvider', () => {
		it('should return first available provider from priority list', async () => {
			vi.stubEnv('PROVIDERS_PRIORITY', 'openai,deepgram,gemini');
			vi.stubEnv('OPENAI_API_KEY', 'test-key');

			const { getDefaultProvider } = await import('../../src/config');

			expect(getDefaultProvider()).toBe('openai');
		});

		it('should skip unavailable providers in priority list', async () => {
			vi.stubEnv('PROVIDERS_PRIORITY', 'openai,deepgram,gemini');
			vi.stubEnv('DEEPGRAM_API_KEY', 'test-key'); // Only deepgram available

			const { getDefaultProvider } = await import('../../src/config');

			expect(getDefaultProvider()).toBe('deepgram');
		});

		it('should return null when no providers available', async () => {
			const { getDefaultProvider } = await import('../../src/config');

			expect(getDefaultProvider()).toBeNull();
		});

		it('should respect priority order', async () => {
			vi.stubEnv('PROVIDERS_PRIORITY', 'deepgram,openai,gemini');
			vi.stubEnv('OPENAI_API_KEY', 'test-key-1');
			vi.stubEnv('DEEPGRAM_API_KEY', 'test-key-2');

			const { getDefaultProvider } = await import('../../src/config');

			// Deepgram comes first in priority
			expect(getDefaultProvider()).toBe('deepgram');
		});
	});

	describe('isValidProvider', () => {
		it('should return true for valid providers', async () => {
			const { isValidProvider } = await import('../../src/config');

			expect(isValidProvider('openai')).toBe(true);
			expect(isValidProvider('gemini')).toBe(true);
			expect(isValidProvider('deepgram')).toBe(true);
			expect(isValidProvider('dummy')).toBe(true);
		});

		it('should return false for invalid providers', async () => {
			const { isValidProvider } = await import('../../src/config');

			expect(isValidProvider('invalid')).toBe(false);
			expect(isValidProvider('anthropic')).toBe(false);
			expect(isValidProvider('')).toBe(false);
		});
	});

	describe('XAI_STT_ENDPOINTS', () => {
		const EU = 'wss://eu-west-1.api.x.ai/v1/stt';

		beforeEach(() => {
			vi.spyOn(console, 'warn').mockImplementation(() => {});
		});

		it('is empty when unset, with nothing dropped', async () => {
			const { config } = await import('../../src/config');
			expect(config.xai.sttEndpoints.size).toBe(0);
			expect(config.xai.sttEndpointsDropped).toBe(0);
		});

		it('maps names to wss URLs', async () => {
			vi.stubEnv('XAI_STT_ENDPOINTS', JSON.stringify({ eu: EU, 'us-east': 'wss://api.x.ai/v1/stt' }));
			const { config } = await import('../../src/config');
			expect(config.xai.sttEndpoints.get('eu')).toBe(EU);
			expect(config.xai.sttEndpoints.get('us-east')).toBe('wss://api.x.ai/v1/stt');
			expect(config.xai.sttEndpointsDropped).toBe(0);
		});

		it('an empty object is valid: nothing is loaded and nothing is dropped', async () => {
			vi.stubEnv('XAI_STT_ENDPOINTS', '{}');
			const { config } = await import('../../src/config');
			expect(config.xai.sttEndpoints.size).toBe(0);
			expect(config.xai.sttEndpointsDropped).toBe(0);
		});

		it('ignores a value that is not valid JSON or not an object, with a warning, and counts it as dropped', async () => {
			const { parseEndpointMap, configWarnings } = await import('../../src/config');
			const bad = parseEndpointMap('XAI_STT_ENDPOINTS', '{bad');
			expect(bad).toMatchObject({ dropped: 1 });
			expect(bad.map.size).toBe(0);
			expect(parseEndpointMap('XAI_STT_ENDPOINTS', '[1]')).toMatchObject({ dropped: 1 });
			// The warning carries the SyntaxError message, so an operator can find the typo.
			expect(configWarnings.find((w) => w.startsWith('XAI_STT_ENDPOINTS is not valid JSON ('))).toMatch(/\(.*(JSON|position|token).*\)/i);
			expect(configWarnings).toContain('XAI_STT_ENDPOINTS must be a JSON object that maps names to wss URLs; ignoring it');
		});

		it('drops an entry whose URL has credentials, a query or a fragment, and never prints it', async () => {
			// These pass a scheme-only check. The URL is logged when a connection opens, and a query would
			// corrupt the stream URL that XAIBackend builds from it.
			const { parseEndpointMap, configWarnings } = await import('../../src/config');
			const { map, dropped } = parseEndpointMap(
				'XAI_STT_ENDPOINTS',
				JSON.stringify({
					ok: EU,
					userinfo: 'wss://user:hunter2@api.x.ai/v1/stt',
					query: 'wss://api.x.ai/v1/stt?token=hunter2',
					fragment: 'wss://api.x.ai/v1/stt#hunter2',
				}),
			);
			expect([...map.keys()]).toEqual(['ok']);
			expect(dropped).toBe(3);
			const warnings = configWarnings.join('\n');
			for (const name of ['userinfo', 'query', 'fragment']) {
				expect(warnings).toContain(`entry "${name}" is not a wss URL without credentials, query or fragment`);
			}
			expect(warnings).not.toContain('hunter2');
		});

		it('removes surrounding whitespace from a URL, so it does not reach the stream URL', async () => {
			// `new URL` ignores the whitespace, so without the trim the raw value would be stored and the
			// stream URL would become ".../stt%20?...", which xAI answers with 404.
			const { parseEndpointMap } = await import('../../src/config');
			const { map, dropped } = parseEndpointMap('XAI_STT_ENDPOINTS', JSON.stringify({ eu: `  ${EU} \n` }));
			expect(map.get('eu')).toBe(EU);
			expect(dropped).toBe(0);
		});

		it('never loads a name that is an inherited property name or __proto__', async () => {
			const { parseEndpointMap } = await import('../../src/config');
			// JSON.parse makes "__proto__" an own key. The name rule drops it, and a Map never reads the prototype.
			const { map, dropped } = parseEndpointMap('XAI_STT_ENDPOINTS', '{"__proto__":"wss://api.x.ai/v1/stt","ok":"wss://api.x.ai/v1/stt"}');
			expect([...map.keys()]).toEqual(['ok']);
			expect(dropped).toBe(1);
			expect(map.get('constructor')).toBeUndefined();
			expect(map.get('__proto__')).toBeUndefined();
		});

		it('a name must start with a letter or digit and is not lower-cased: "-eu" and "EU" are dropped, with the reason', async () => {
			const { parseEndpointMap, configWarnings } = await import('../../src/config');
			const { map, dropped } = parseEndpointMap('XAI_STT_ENDPOINTS', JSON.stringify({ '-eu': EU, EU: EU, eu: EU }));
			expect([...map.keys()]).toEqual(['eu']);
			expect(dropped).toBe(2);
			expect(configWarnings.join('\n')).toContain('that start with a letter or digit');
		});

		it('drops one bad entry and keeps the others, and never prints a URL in the warning', async () => {
			const { parseEndpointMap, configWarnings } = await import('../../src/config');
			const secretUrl = 'https://user:hunter2@api.x.ai/v1/stt';
			const { map, dropped } = parseEndpointMap(
				'XAI_STT_ENDPOINTS',
				JSON.stringify({ eu: EU, http: secretUrl, 'Bad Name': EU, num: 5 }),
			);
			expect([...map.keys()]).toEqual(['eu']);
			expect(dropped).toBe(3);
			const warnings = configWarnings.join('\n');
			expect(warnings).toContain('entry "http" is not a wss URL');
			expect(warnings).toContain('"Bad Name"');
			expect(warnings).toContain('entry "num" is not a wss URL');
			expect(warnings).not.toContain('hunter2');
		});
	});

	describe('Provider Configuration', () => {
		it('should load OpenAI configuration', async () => {
			vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');
			vi.stubEnv('OPENAI_MODEL', 'gpt-4o-transcribe');
			vi.stubEnv('OPENAI_TRANSCRIPTION_PROMPT', 'Custom prompt');

			const { config } = await import('../../src/config');

			expect(config.openai.apiKey).toBe('test-openai-key');
			expect(config.openai.model).toBe('gpt-4o-transcribe');
			expect(config.openai.transcriptionPrompt).toBe('Custom prompt');
		});

		it('should load Deepgram configuration', async () => {
			vi.stubEnv('DEEPGRAM_API_KEY', 'test-deepgram-key');
			vi.stubEnv('DEEPGRAM_MODEL', 'nova-2-general');
			vi.stubEnv('DEEPGRAM_LANGUAGE', 'en');
			vi.stubEnv('DEEPGRAM_ENCODING', 'opus');
			vi.stubEnv('DEEPGRAM_PUNCTUATE', 'true');
			vi.stubEnv('DEEPGRAM_DIARIZE', 'true');

			const { config } = await import('../../src/config');

			expect(config.deepgram.apiKey).toBe('test-deepgram-key');
			expect(config.deepgram.model).toBe('nova-2-general');
			expect(config.deepgram.language).toBe('en');
			expect(config.deepgram.encoding).toBe('opus');
			expect(config.deepgram.punctuate).toBe(true);
			expect(config.deepgram.diarize).toBe(true);
		});

		it('should load Gemini configuration', async () => {
			vi.stubEnv('GEMINI_API_KEY', 'test-gemini-key');
			vi.stubEnv('GEMINI_MODEL', 'gemini-2.0');

			const { config } = await import('../../src/config');

			expect(config.gemini.apiKey).toBe('test-gemini-key');
			expect(config.gemini.model).toBe('gemini-2.0');
		});
	});
});
