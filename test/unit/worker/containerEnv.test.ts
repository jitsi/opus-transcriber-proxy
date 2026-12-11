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
 * Unit tests for worker/containerEnv.ts: the container environment the Worker builds from its
 * bindings, the instance-name env, and the `worker` block merged into the container's `info`.
 */
import { describe, it, expect, vi } from 'vitest';
import type { Env } from '../../../worker/env';
import { buildContainerEnvVars, buildWorkerInfo, instanceNameEnv } from '../../../worker/containerEnv';

const env = (overrides: Partial<Env> = {}): Env => ({ OPENAI_API_KEY: 'sk-test', ...overrides }) as unknown as Env;

describe('buildContainerEnvVars', () => {
	it('applies the container-side defaults when the Worker env is minimal', () => {
		const vars = buildContainerEnvVars(env());
		expect(vars.OPENAI_API_KEY).toBe('sk-test');
		expect(vars.OPENAI_MODEL).toBe('gpt-4o-transcribe');
		expect(vars.PROVIDERS_PRIORITY).toBe('openai');
		expect(vars.LOG_LEVEL).toBe('info');
		expect(vars.PORT).toBe('8080');
		expect(vars.HOST).toBe('0.0.0.0');
	});

	it('forwards an unset XAI_API_KEY as empty so the container disables the provider', () => {
		expect(buildContainerEnvVars(env()).XAI_API_KEY).toBe('');
		expect(buildContainerEnvVars(env({ XAI_API_KEY: 'xai-k' })).XAI_API_KEY).toBe('xai-k');
	});

	it('forwards the optional knobs only when set', () => {
		const unset = buildContainerEnvVars(env());
		for (const key of ['XAI_ENDPOINTING', 'XAI_STT_URL', 'XAI_STT_ENDPOINTS', 'ENABLE_TEXT_TRANSLATION', 'OPENAI_TRANSLATION_MODEL', 'ENABLE_AGENT',
			'AGENT_SHARED_SECRET', 'AGENT_PROVISIONING_URL', 'AGENT_PROVISIONING_TOKEN', 'AGENT_PROVISIONING_HOST', 'AGENT_PROVISIONING_ROUTING',
			'AGENT_ALLOWED_HOSTS', 'AGENT_DENIED_HOSTS', 'AGENT_ALLOWED_PORTS', 'AGENT_DIAL_TIMEOUT_MS']) {
			expect(unset).not.toHaveProperty(key);
		}
		const set = buildContainerEnvVars(env({
			XAI_ENDPOINTING: '850',
			XAI_STT_ENDPOINTS: '{"eu":"wss://eu-west-1.api.x.ai/v1/stt"}',
			ENABLE_TEXT_TRANSLATION: 'true',
			ENABLE_AGENT: 'true',
			AGENT_PROVISIONING_URL: 'https://signal-api.example/voice-agent',
			AGENT_PROVISIONING_ROUTING: 'haproxy',
			AGENT_ALLOWED_HOSTS: '.example.com',
			AGENT_DENIED_HOSTS: '.example.net',
			AGENT_ALLOWED_PORTS: '443,8443',
			AGENT_DIAL_TIMEOUT_MS: '5000',
		}));
		expect(set.XAI_ENDPOINTING).toBe('850');
		expect(set.XAI_STT_ENDPOINTS).toBe('{"eu":"wss://eu-west-1.api.x.ai/v1/stt"}');
		expect(set.ENABLE_TEXT_TRANSLATION).toBe('true');
		expect(set.ENABLE_AGENT).toBe('true');
		expect(set.AGENT_PROVISIONING_URL).toBe('https://signal-api.example/voice-agent');
		expect(set.AGENT_PROVISIONING_ROUTING).toBe('haproxy');
		expect(set.AGENT_ALLOWED_HOSTS).toBe('.example.com');
		expect(set.AGENT_DENIED_HOSTS).toBe('.example.net');
		expect(set.AGENT_ALLOWED_PORTS).toBe('443,8443');
		expect(set.AGENT_DIAL_TIMEOUT_MS).toBe('5000');
	});

	it('forwards "0" for the talk-silence timeout (a non-empty string disables, it must not be dropped)', () => {
		expect(buildContainerEnvVars(env({ TRANSLATION_TALK_SILENCE_TIMEOUT_MS: '0' })).TRANSLATION_TALK_SILENCE_TIMEOUT_MS).toBe('0');
	});

	it('forwards OTLP_STALE_MARKER_SENDS only when set, including "0", which disables the stale markers', () => {
		expect(buildContainerEnvVars(env())).not.toHaveProperty('OTLP_STALE_MARKER_SENDS');
		expect(buildContainerEnvVars(env({ OTLP_STALE_MARKER_SENDS: '0' })).OTLP_STALE_MARKER_SENDS).toBe('0');
	});

	it('derives LOG_LEVEL from DEBUG unless LOG_LEVEL is set explicitly', () => {
		expect(buildContainerEnvVars(env({ DEBUG: 'true' })).LOG_LEVEL).toBe('debug');
		expect(buildContainerEnvVars(env({ DEBUG: 'true', LOG_LEVEL: 'warn' })).LOG_LEVEL).toBe('warn');
		expect(buildContainerEnvVars(env({ DEBUG: 'true' })).DEBUG).toBe('true');
	});

	it('forwards the container settings it previously did not, when set', () => {
		const unset = buildContainerEnvVars(env());
		for (const key of ['GEMINI_MODEL', 'OPENAI_TURN_DETECTION', 'SESSION_RESUME_GRACE_PERIOD', 'DUMP_WEBSOCKET_MESSAGES', 'SLEEP_AFTER']) {
			expect(unset).not.toHaveProperty(key);
		}
		const set = buildContainerEnvVars(env({ GEMINI_MODEL: 'g', SESSION_RESUME_GRACE_PERIOD: '30', SLEEP_AFTER: '10m' }));
		expect(set).toMatchObject({ GEMINI_MODEL: 'g', SESSION_RESUME_GRACE_PERIOD: '30', SLEEP_AFTER: '10m' });
	});

	it('forwards OPENAI_CUSTOM_PARTICIPANT_PARAM only when set', () => {
		expect(buildContainerEnvVars(env())).not.toHaveProperty('OPENAI_CUSTOM_PARTICIPANT_PARAM');
		expect(buildContainerEnvVars(env({ OPENAI_CUSTOM_PARTICIPANT_PARAM: 'participant' })).OPENAI_CUSTOM_PARTICIPANT_PARAM).toBe('participant');
	});

	it('forwards a JSON object binding as JSON, not as "[object Object]"', () => {
		// A wrangler `vars` entry can be an object, and KV accepts one for these variables too.
		const set = buildContainerEnvVars(
			env({
				XAI_STT_ENDPOINTS: { eu: 'wss://eu-west-1.api.x.ai/v1/stt' },
				OPENAI_TURN_DETECTION: { type: 'server_vad', threshold: 0.6 },
			} as never),
		);
		expect(set.XAI_STT_ENDPOINTS).toBe('{"eu":"wss://eu-west-1.api.x.ai/v1/stt"}');
		expect(set.OPENAI_TURN_DETECTION).toBe('{"type":"server_vad","threshold":0.6}');
		// A string binding is forwarded as it is.
		expect(buildContainerEnvVars(env({ XAI_STT_ENDPOINTS: '{"eu":"wss://api.x.ai/v1/stt"}' })).XAI_STT_ENDPOINTS).toBe('{"eu":"wss://api.x.ai/v1/stt"}');
	});

	it('never forwards a Worker-only variable', () => {
		const vars = buildContainerEnvVars(env({ USE_DISPATCHER: 'true', TRANSLATION_USAGE_URL: 'https://u', SOURCE_IMAGE_TAG: 't' }));
		expect(vars).not.toHaveProperty('USE_DISPATCHER');
		expect(vars).not.toHaveProperty('TRANSLATION_USAGE_URL');
		expect(vars).not.toHaveProperty('SOURCE_IMAGE_TAG');
	});

	it('passes CONFIG_OVERRIDES only when an override applied', () => {
		expect(buildContainerEnvVars(env())).not.toHaveProperty('CONFIG_OVERRIDES');
		expect(buildContainerEnvVars(env(), {})).not.toHaveProperty('CONFIG_OVERRIDES');
		expect(buildContainerEnvVars(env(), { XAI_ENDPOINTING: '1200' }).CONFIG_OVERRIDES).toBe('{"XAI_ENDPOINTING":"1200"}');
	});

	it('does not include CONTAINER_INSTANCE_NAME itself (TranscriberContainer adds it)', () => {
		expect(buildContainerEnvVars(env())).not.toHaveProperty('CONTAINER_INSTANCE_NAME');
	});
});

describe('instanceNameEnv', () => {
	const id = (name?: string) => ({ name, toString: () => 'deadbeef' }) as unknown as DurableObjectId;

	it('uses the name the Durable Object was looked up by', () => {
		expect(instanceNameEnv(id('session-abc'))).toEqual({ CONTAINER_INSTANCE_NAME: 'session-abc' });
	});

	it('returns nothing and warns for an unnamed id', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		expect(instanceNameEnv(id(undefined))).toEqual({});
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toContain('deadbeef');
	});
});

describe('buildWorkerInfo', () => {
	const request = (cf?: Record<string, unknown>) => {
		const r = new Request('https://example.test/transcribe');
		if (cf) Object.defineProperty(r, 'cf', { value: cf });
		return r;
	};

	it('always records presence and the routing mode, defaulting to session', () => {
		expect(buildWorkerInfo(request(), env())).toEqual({ present: true, routingMode: 'session' });
		expect(buildWorkerInfo(request(), env({ ROUTING_MODE: 'pool' })).routingMode).toBe('pool');
	});

	it('adds the deployed version and the edge location when available', () => {
		const info = buildWorkerInfo(
			request({ colo: 'VIE', country: 'AT', city: 'Vienna' }),
			env({ CF_VERSION_METADATA: { id: 'v-1', tag: 'abc', timestamp: 't' } }),
		);
		expect(info).toMatchObject({ versionId: 'v-1', versionTag: 'abc', colo: 'VIE', country: 'AT', city: 'Vienna' });
	});

	it('omits location fields that request.cf does not carry', () => {
		const info = buildWorkerInfo(request({ colo: 'VIE' }), env());
		expect(info.colo).toBe('VIE');
		expect(info).not.toHaveProperty('country');
		expect(info).not.toHaveProperty('city');
		expect(info).not.toHaveProperty('versionId');
	});

	it('records the applied overrides, each under its own field, and nothing when none applied', () => {
		expect(buildWorkerInfo(request(), env(), {})).not.toHaveProperty('providerOverride');
		expect(buildWorkerInfo(request(), env(), { transcribe: 'deepgram' })).toMatchObject({ providerOverride: 'deepgram' });
		expect(buildWorkerInfo(request(), env(), { transcribe: 'deepgram' })).not.toHaveProperty('textTranslationProviderOverride');
		expect(buildWorkerInfo(request(), env(), { 'text-translation': 'google' })).toMatchObject({ textTranslationProviderOverride: 'google' });
		// The translate slot is reported by the Worker's own /translate info, never through this builder.
		expect(buildWorkerInfo(request(), env(), { translate: 'xai' })).not.toHaveProperty('providerOverride');
	});
});
