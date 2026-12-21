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
 * Tests for openai_custom provider validation in handleWebSocketConnection.
 *
 * server.ts has module-level side effects (server.listen, telemetry init) so
 * all of its dependencies are mocked to prevent network activity in tests.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ISessionParameters } from '../../src/utils';

// State that the config mock reads. vi.hoisted makes it available to the hoisted vi.mock factory.
const providerState = vi.hoisted(() => ({ defaultProvider: 'openai' as string | null }));

// The /agent proxies server.ts created, with the options it gave each and the handlers it registered on it.
const agentSessions = vi.hoisted(() => [] as Array<{ options: any; handlers: Record<string, (...args: any[]) => void> }>);

// ── Mock all server.ts dependencies before the module loads ──────────────────
// Note: vi.mock() factories are hoisted – no references to outer variables allowed.

vi.mock('http', () => {
	const mockServer = { on: vi.fn(), listen: vi.fn(), close: vi.fn() }; // listen does NOT call its callback
	return { default: { createServer: vi.fn(() => mockServer) } };
});

vi.mock('ws', () => ({
	WebSocketServer: vi.fn(() => ({ on: vi.fn() })),
	WebSocket: vi.fn(),
}));

vi.mock('../../src/telemetry', () => ({
	initTelemetry: vi.fn(),
	initTelemetryLogs: vi.fn(),
	shutdownTelemetry: vi.fn().mockResolvedValue(undefined),
	shutdownTelemetryLogs: vi.fn().mockResolvedValue(undefined),
	isTelemetryEnabled: vi.fn().mockReturnValue(false),
}));

vi.mock('../../src/logger', () => ({
	default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
	addOtlpTransport: vi.fn(),
}));

vi.mock('../../src/metrics', () => ({
	setMetricDebug: vi.fn(),
	writeMetric: vi.fn(),
}));

vi.mock('../../src/telemetry/instruments', () => ({
	getInstruments: vi.fn().mockReturnValue({
		clientWebsocketCloseTotal: { add: vi.fn() },
		transcriptionsDeliveredTotal: { add: vi.fn() },
	}),
}));

vi.mock('../../src/SessionManager', () => ({
	sessionManager: {
		hasSession: vi.fn().mockReturnValue(false),
		hasActiveSession: vi.fn().mockReturnValue(false),
		getActiveSession: vi.fn(),
		getDetachedSession: vi.fn(),
		reattachSession: vi.fn(),
		registerSession: vi.fn(),
		unregisterSession: vi.fn(),
		detachSession: vi.fn(),
		shutdown: vi.fn(),
		getStats: vi.fn().mockReturnValue({ active: 2, detached: 1 }),
	},
}));

vi.mock('../../src/config', () => ({
	config: {
		sessionResumeEnabled: false,
		debug: false,
		broadcastTranscripts: false,
		dumpWebSocketMessages: false,
		dumpTranscripts: false,
		dumpBasePath: '/tmp',
		useDispatcher: false,
		openaiCustomRequireWss: true,
		xai: { sttEndpoints: new Map([['eu', 'wss://eu-west-1.api.x.ai/v1/stt']]) },
		dispatcher: { wsUrl: '', headers: {} },
		server: { port: 8080, host: '0.0.0.0' },
		textTranslation: {
			enabled: true,
			providersPriority: ['openai'],
			enableStub: false,
			historyTurns: 6,
			historyMaxChars: 2000,
			includeSpeakers: true,
			timeoutMs: 10000,
			openai: { apiKey: 'sk-test', url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini' },
			xai: { apiKey: '', url: 'https://api.x.ai/v1/chat/completions', model: 'grok-4.20-0309-non-reasoning' },
			gemini: { apiKey: '', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-3.5-flash-lite' },
			google: { apiKey: '', credentialsJson: '', url: 'https://translation.googleapis.com/language/translate/v2' },
		},
	},
	// Plain functions (not vi.fn) so mockReset doesn't clear their implementations
	getAvailableProviders: () => ['openai', 'openai_custom'],
	getDefaultProvider: () => providerState.defaultProvider,
	isValidProvider: (p: string) => ['openai', 'openai_custom', 'deepgram', 'gemini', 'xai', 'dummy'].includes(p),
	isProviderAvailable: () => true,
}));

vi.mock('../../src/transcriberproxy', () => ({
	TranscriberProxy: vi.fn().mockImplementation(() => ({
		on: vi.fn(),
		getOptions: vi.fn().mockReturnValue({ sendBack: false, sendBackInterim: false }),
		getWebSocket: vi.fn(),
		close: vi.fn(),
	})),
}));

// Mocked so server.ts's import graph does not pull in the real TranslatorConnection, which statically loads
// the opus WASM (dist/*.cjs). Keeps this unit test independent of `build:wasm`.
vi.mock('../../src/translatorproxy', () => ({
	TranslatorProxy: vi.fn().mockImplementation(() => ({
		on: vi.fn(),
		close: vi.fn(),
	})),
}));

vi.mock('../../src/TranslatorConnection', () => ({
	// Plain function (not vi.fn) so mockReset doesn't clear the implementation.
	normalizeTargetLanguage: (lang: string) => lang,
}));

vi.mock('../../src/agent/endpointSocket', () => ({ openEndpointSocket: vi.fn() }));

vi.mock('../../src/agentproxy', () => ({
	CLOSE_CODE_ENDPOINT_UNREACHABLE: 4002,
	ENDPOINT_UNREACHABLE: 'endpoint unreachable',
	// Plain class (not vi.fn) so mockReset doesn't clear the implementation.
	AgentProxy: class {
		handlers: Record<string, (...args: any[]) => void> = {};
		constructor(_ws: unknown, public options: any, public runtime: any) {
			agentSessions.push(this);
		}
		on(event: string, handler: (...args: any[]) => void) {
			this.handlers[event] = handler;
		}
	},
}));

// The status reports server.ts gave the provisioning client, as their arguments.
const statusReports = vi.hoisted(() => [] as unknown[][]);
// What the provisioning client answers a dial config request with; unset, the API did not answer.
const dialConfig = vi.hoisted(() => ({ result: undefined as unknown }));

vi.mock('../../src/agent/ProvisioningClient', () => ({
	// Plain class (not vi.fn) so mockReset doesn't clear the implementation.
	ProvisioningClient: class {
		enabled = true;
		async report(...args: unknown[]) {
			statusReports.push(args);
		}
		// What a connection without the dev endpoint parameter gets.
		async fetchDialConfig() {
			return dialConfig.result ?? { status: 'unavailable', reason: 'provisioning API unavailable' };
		}
	},
}));

// A name under .invalid has no address; any other resolves to a public one.
vi.mock('node:dns/promises', () => ({
	// Plain function (not vi.fn) so mockReset doesn't clear the implementation.
	lookup: async (host: string) => {
		if (host.endsWith('.invalid')) {
			throw new Error(`getaddrinfo ENOTFOUND ${host}`);
		}
		return [{ address: '93.184.216.34' }];
	},
}));

vi.mock('../../src/translate/nodeRuntime', () => ({
	// Plain function (not vi.fn) so mockReset doesn't clear the implementation.
	createNodeTranslationRuntime: () => ({}),
}));

// ── Import the function under test and mocked config ─────────────────────────

import { handleWebSocketConnection } from '../../src/server';
import { config as mockedConfig } from '../../src/config';
import { TranscriberProxy } from '../../src/transcriberproxy';
import http from 'http';
import { WebSocketServer } from 'ws';
import { sessionManager } from '../../src/SessionManager';
import { getInstruments } from '../../src/telemetry/instruments';
import { openEndpointSocket } from '../../src/agent/endpointSocket';
import logger from '../../src/logger';

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeMockWs() {
	return { close: vi.fn(), addEventListener: vi.fn(), send: vi.fn(), readyState: 1 };
}

const openaiCustomParams: ISessionParameters = {
	url: new URL('ws://localhost/transcribe'),
	sessionId: undefined,
	useDispatcher: false,
	sendBack: true,
	sendBackInterim: false,
	encoding: 'opus',
	tags: [],
	provider: 'openai_custom',
	openaiCustomUrl: undefined,
};

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('handleWebSocketConnection – openai_custom validation', () => {
	let mockWs: ReturnType<typeof makeMockWs>;

	beforeEach(() => {
		mockWs = makeMockWs();
		(mockedConfig as any).openaiCustomRequireWss = true; // reset to default before each test

		// mockReset (vitest config) clears vi.fn() implementations before each test – re-apply.
		vi.mocked(TranscriberProxy as any).mockReturnValue({
			on: vi.fn(),
			getOptions: () => ({ sendBack: false, sendBackInterim: false }),
			getWebSocket: vi.fn(),
			close: vi.fn(),
		});
	});

	it('closes with 1002 when X-Custom-Openai-Api-Key header is missing', () => {
		handleWebSocketConnection(
			mockWs as any,
			{ ...openaiCustomParams, openaiCustomUrl: 'wss://api.example.com/v1/realtime' },
			undefined, // no API key
		);

		expect(mockWs.close).toHaveBeenCalledOnce();
		expect(mockWs.close).toHaveBeenCalledWith(1002, expect.stringContaining('X-Custom-Openai-Api-Key'));
	});

	it('closes with 1002 when openaiCustomUrl parameter is missing', () => {
		handleWebSocketConnection(
			mockWs as any,
			{ ...openaiCustomParams, openaiCustomUrl: undefined },
			'sk-test-key',
		);

		expect(mockWs.close).toHaveBeenCalledOnce();
		expect(mockWs.close).toHaveBeenCalledWith(1002, expect.stringContaining('openaiCustomUrl'));
	});

	it('closes with 1002 when openaiCustomUrl is not a valid URL', () => {
		handleWebSocketConnection(
			mockWs as any,
			{ ...openaiCustomParams, openaiCustomUrl: 'not-a-url' },
			'sk-test-key',
		);

		expect(mockWs.close).toHaveBeenCalledOnce();
		expect(mockWs.close).toHaveBeenCalledWith(1002, expect.stringContaining('not a valid URL'));
	});

	it('closes with 1002 when openaiCustomUrl uses ws:// and requireWss is true', () => {
		handleWebSocketConnection(
			mockWs as any,
			{ ...openaiCustomParams, openaiCustomUrl: 'ws://api.example.com/v1/realtime' },
			'sk-test-key',
		);

		expect(mockWs.close).toHaveBeenCalledOnce();
		expect(mockWs.close).toHaveBeenCalledWith(1002, expect.stringContaining('wss://'));
	});

	it('does not close with 1002 when openaiCustomUrl uses ws:// and requireWss is false', () => {
		(mockedConfig as any).openaiCustomRequireWss = false;

		handleWebSocketConnection(
			mockWs as any,
			{ ...openaiCustomParams, openaiCustomUrl: 'ws://api.example.com/v1/realtime' },
			'sk-test-key',
		);

		expect(mockWs.close).not.toHaveBeenCalledWith(1002, expect.anything());
	});

	it('does not close with error when both key and valid wss:// URL are provided', () => {
		handleWebSocketConnection(
			mockWs as any,
			{ ...openaiCustomParams, openaiCustomUrl: 'wss://api.example.com/v1/realtime' },
			'sk-test-key',
		);

		expect(mockWs.close).not.toHaveBeenCalledWith(1002, expect.anything());
	});
});

describe('handleWebSocketConnection – xai_stt_endpoint parameter', () => {
	const xaiParams: ISessionParameters = {
		url: new URL('ws://localhost/transcribe'),
		sessionId: undefined,
		useDispatcher: false,
		sendBack: false,
		sendBackInterim: false,
		encoding: 'opus',
		tags: [],
		provider: 'xai',
	};

	beforeEach(() => {
		vi.mocked(TranscriberProxy as any).mockReturnValue({
			on: vi.fn(),
			getOptions: () => ({ sendBack: false, sendBackInterim: false }),
			getWebSocket: vi.fn(),
			close: vi.fn(),
		});
	});

	it('hands a configured endpoint name to the session', () => {
		const mockWs = makeMockWs();
		handleWebSocketConnection(mockWs as any, { ...xaiParams, xaiSttEndpoint: 'eu' }, undefined);

		expect(mockWs.close).not.toHaveBeenCalled();
		expect(TranscriberProxy).toHaveBeenCalledWith(mockWs, expect.objectContaining({ provider: 'xai', xaiSttEndpoint: 'eu' }));
	});

	it('closes with 1002 for a name that is not configured, and starts no session', () => {
		const mockWs = makeMockWs();
		handleWebSocketConnection(mockWs as any, { ...xaiParams, xaiSttEndpoint: 'mars' }, undefined);

		expect(mockWs.close).toHaveBeenCalledOnce();
		expect(mockWs.close).toHaveBeenCalledWith(1002, expect.stringContaining("Unknown xAI STT endpoint 'mars'. Configured endpoints: eu"));
		expect(TranscriberProxy).not.toHaveBeenCalled();
	});

	it('says "none" when no endpoint is configured at all', () => {
		const original = (mockedConfig as any).xai.sttEndpoints;
		(mockedConfig as any).xai.sttEndpoints = new Map();
		try {
			const mockWs = makeMockWs();
			handleWebSocketConnection(mockWs as any, { ...xaiParams, xaiSttEndpoint: 'eu' }, undefined);

			expect(mockWs.close).toHaveBeenCalledWith(1002, expect.stringContaining('Configured endpoints: none'));
			expect(TranscriberProxy).not.toHaveBeenCalled();
		} finally {
			(mockedConfig as any).xai.sttEndpoints = original;
		}
	});

	it('keeps the close reason within the 123 bytes a WebSocket allows, with many endpoints', () => {
		const original = (mockedConfig as any).xai.sttEndpoints;
		(mockedConfig as any).xai.sttEndpoints = new Map(Array.from({ length: 30 }, (_, i) => [`region-${i}`, 'wss://api.x.ai/v1/stt']));
		try {
			const mockWs = makeMockWs();
			handleWebSocketConnection(mockWs as any, { ...xaiParams, xaiSttEndpoint: 'mars' }, undefined);

			const reason = mockWs.close.mock.calls[0][1] as string;
			expect(mockWs.close.mock.calls[0][0]).toBe(1002);
			expect(Buffer.byteLength(reason)).toBeLessThanOrEqual(123);
		} finally {
			(mockedConfig as any).xai.sttEndpoints = original;
		}
	});

	it('closes with 1002, and never moves the audio to another vendor, when the provider is not xAI', () => {
		// An explicit other provider: for example the Worker rewrote `provider` during an outage.
		const mockWs = makeMockWs();
		handleWebSocketConnection(mockWs as any, { ...xaiParams, provider: 'openai', xaiSttEndpoint: 'eu' }, undefined);

		expect(mockWs.close).toHaveBeenCalledOnce();
		expect(mockWs.close).toHaveBeenCalledWith(1002, expect.stringContaining('needs the xAI provider, but the provider for this connection is openai'));
		expect(TranscriberProxy).not.toHaveBeenCalled();
	});

	it('checks the resolved default provider, not only the requested one', () => {
		// No `provider` parameter: the default applies. With xAI as the default the name is honoured.
		providerState.defaultProvider = 'xai';
		try {
			const mockWs = makeMockWs();
			handleWebSocketConnection(mockWs as any, { ...xaiParams, provider: undefined, xaiSttEndpoint: 'eu' }, undefined);
			expect(mockWs.close).not.toHaveBeenCalled();
			expect(TranscriberProxy).toHaveBeenCalledWith(mockWs, expect.objectContaining({ provider: 'xai', xaiSttEndpoint: 'eu' }));

			// With another default, the same request closes instead of reaching that provider.
			providerState.defaultProvider = 'openai';
			vi.mocked(TranscriberProxy as any).mockClear();
			const otherWs = makeMockWs();
			handleWebSocketConnection(otherWs as any, { ...xaiParams, provider: undefined, xaiSttEndpoint: 'eu' }, undefined);
			expect(otherWs.close).toHaveBeenCalledWith(1002, expect.stringContaining('provider for this connection is openai'));
			expect(TranscriberProxy).not.toHaveBeenCalled();
		} finally {
			providerState.defaultProvider = 'openai';
		}
	});

	it('does not touch a connection that names no endpoint', () => {
		const mockWs = makeMockWs();
		handleWebSocketConnection(mockWs as any, { ...xaiParams, provider: 'openai' }, undefined);

		expect(mockWs.close).not.toHaveBeenCalled();
		expect(TranscriberProxy).toHaveBeenCalled();
	});

	describe('resuming a session', () => {
		/** A session as the manager holds it, created with the given endpoint (undefined = the default). */
		const sessionWith = (xaiSttEndpoint?: string) => ({
			on: vi.fn(),
			getOptions: () => ({ sendBack: false, sendBackInterim: false, xaiSttEndpoint }),
			getWebSocket: vi.fn(),
			reattachWebSocket: vi.fn(),
			close: vi.fn(),
		});
		const resume = (kind: 'active' | 'detached', existing: ReturnType<typeof sessionWith>) => {
			if (kind === 'active') {
				vi.mocked(sessionManager.hasActiveSession).mockReturnValue(true);
				vi.mocked(sessionManager.getActiveSession as any).mockReturnValue(existing);
			} else {
				vi.mocked(sessionManager.hasSession).mockReturnValue(true);
				vi.mocked(sessionManager.getDetachedSession as any).mockReturnValue(existing);
				vi.mocked(sessionManager.reattachSession as any).mockReturnValue(existing);
			}
		};

		for (const kind of ['active', 'detached'] as const) {
			describe(`a ${kind} session`, () => {
				it('is refused with 1002, and left as it was, when the connection names another endpoint than the session uses', () => {
					const existing = sessionWith('eu');
					resume(kind, existing);
					const mockWs = makeMockWs();

					handleWebSocketConnection(mockWs as any, { ...xaiParams, sessionId: 's-resume', xaiSttEndpoint: 'us' }, undefined);

					expect(mockWs.close).toHaveBeenCalledWith(1002, expect.stringContaining("uses xAI STT endpoint eu, not 'us'"));
					// Not resumed: a refused connection must not kill the current connection or cancel the grace timer.
					expect(existing.reattachWebSocket).not.toHaveBeenCalled();
					expect(sessionManager.reattachSession).not.toHaveBeenCalled();
					expect(TranscriberProxy).not.toHaveBeenCalled();
				});

				it('is refused when the session was created on the default endpoint and the connection names one', () => {
					const existing = sessionWith(undefined);
					resume(kind, existing);
					const mockWs = makeMockWs();

					handleWebSocketConnection(mockWs as any, { ...xaiParams, sessionId: 's-resume', xaiSttEndpoint: 'eu' }, undefined);

					expect(mockWs.close).toHaveBeenCalledWith(1002, expect.stringContaining("uses xAI STT endpoint default, not 'eu'"));
					expect(existing.reattachWebSocket).not.toHaveBeenCalled();
					expect(sessionManager.reattachSession).not.toHaveBeenCalled();
				});

				it('resumes when the connection names the same endpoint, with no warning', () => {
					const existing = sessionWith('eu');
					resume(kind, existing);
					const mockWs = makeMockWs();

					handleWebSocketConnection(mockWs as any, { ...xaiParams, sessionId: 's-resume', xaiSttEndpoint: 'eu' }, undefined);

					expect(mockWs.close).not.toHaveBeenCalled();
					expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('keeps its xAI STT endpoint'));
				});

				it('resumes, with a warning, when the connection names none and the session has one', () => {
					const existing = sessionWith('eu');
					resume(kind, existing);
					const mockWs = makeMockWs();

					handleWebSocketConnection(mockWs as any, { ...xaiParams, sessionId: 's-resume', xaiSttEndpoint: undefined }, undefined);

					expect(mockWs.close).not.toHaveBeenCalled();
					expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('keeps its xAI STT endpoint eu; this connection named none'));
					expect(TranscriberProxy).not.toHaveBeenCalled(); // resumed, not recreated
				});
			});
		}
	});
});

describe('handleWebSocketConnection – text translation send-back', () => {
	const translation = {
		event: 'transcription-result',
		type: 'translation-result',
		message_id: 'msg-1',
		language: 'fr',
		text: '[FR] hello there',
		participant: { id: 'abc123', tag: 'abc123-a0' },
		timestamp: 1_700_000_000_000,
	};

	/**
	 * Connect with the given options and return the 'translation' handler server.ts registered on the session,
	 * together with the WebSocket it should send on.
	 */
	function connectAndGetTranslationHandler(options: { sendBack: boolean }) {
		const mockWs = makeMockWs();
		const handlers = new Map<string, Function>();
		vi.mocked(TranscriberProxy as any).mockReturnValue({
			on: vi.fn((event: string, handler: Function) => handlers.set(event, handler)),
			getOptions: () => ({ sendBack: options.sendBack, sendBackInterim: false }),
			getWebSocket: () => mockWs,
			close: vi.fn(),
		});

		handleWebSocketConnection(mockWs as any, { ...openaiCustomParams, provider: 'openai' }, undefined);

		return { mockWs, handler: handlers.get('translation') };
	}

	it('sends a translation back when sendBack is set', () => {
		const { mockWs, handler } = connectAndGetTranslationHandler({ sendBack: true });

		expect(handler).toBeDefined();
		handler!(translation);

		expect((mockWs as any).send).toHaveBeenCalledWith(JSON.stringify(translation));
	});

	it('does not send a translation when sendBack is not set', () => {
		const { mockWs, handler } = connectAndGetTranslationHandler({ sendBack: false });

		handler!(translation);

		expect((mockWs as any).send).not.toHaveBeenCalled();
	});

	it('does not throw when the WebSocket is no longer open', () => {
		const { mockWs, handler } = connectAndGetTranslationHandler({ sendBack: true });
		(mockWs as any).readyState = 3; // CLOSED

		expect(() => handler!(translation)).not.toThrow();
		expect((mockWs as any).send).not.toHaveBeenCalled();
	});
});

describe('handleWebSocketConnection – text_translation_provider parameter', () => {
	/** Connect with the given param and return the options server.ts passed to TranscriberProxy. */
	function connectWith(textTranslationProvider: string | undefined) {
		const mockWs = makeMockWs();
		vi.mocked(TranscriberProxy as any).mockReturnValue({
			on: vi.fn(),
			getOptions: () => ({ sendBack: false, sendBackInterim: false }),
			getWebSocket: () => mockWs,
			close: vi.fn(),
		});

		handleWebSocketConnection(
			mockWs as any,
			{ ...openaiCustomParams, provider: 'openai', textTranslationProvider },
			undefined,
		);

		return { mockWs, options: vi.mocked(TranscriberProxy as any).mock.calls[0][1] };
	}

	it('passes an available provider through to the session', () => {
		const { options } = connectWith('openai');

		expect(options.textTranslationProvider).toBe('openai');
	});

	it('falls back to the default for a provider name that does not exist', () => {
		const { mockWs, options } = connectWith('deepl');

		expect(options.textTranslationProvider).toBeUndefined();
		// Text translation is an addition to the session: a stale URL template must not take
		// transcription down with it.
		expect((mockWs as any).close).not.toHaveBeenCalled();
	});

	it('falls back to the default for a known provider with no credential', () => {
		const { mockWs, options } = connectWith('gemini');

		expect(options.textTranslationProvider).toBeUndefined();
		expect((mockWs as any).close).not.toHaveBeenCalled();
	});

	it('leaves the session on the configured default when the parameter is absent', () => {
		const { options } = connectWith(undefined);

		expect(options.textTranslationProvider).toBeUndefined();
	});
});

describe('HTTP request handler', () => {
	// server.ts calls http.createServer(handler) at import time; grab that handler.
	const requestHandler = (http.createServer as any).mock.calls[0][0] as (req: any, res: any) => void;
	// Likewise the 'upgrade' handler it registered and the WebSocketServer it built.
	const mockServer = (http.createServer as any).mock.results[0].value;
	const upgradeHandler = mockServer.on.mock.calls.find(([event]: [string]) => event === 'upgrade')[1] as (
		req: any,
		socket: any,
		head: Buffer,
	) => void;
	const wss = (WebSocketServer as any).mock.results[0].value;

	function makeMockRes() {
		return { writeHead: vi.fn(), end: vi.fn() };
	}

	function statusCounts() {
		const res = makeMockRes();
		requestHandler({ url: '/status', method: 'GET', headers: {} }, res);

		return JSON.parse(res.end.mock.calls[0][0]);
	}

	/** Mocks every /agent instrument: mockReset (vitest config) clears the instruments mock before each test. */
	function mockAgentInstruments() {
		const instruments = {
			agentUpgradeRejectionsTotal: { add: vi.fn() },
			agentDialFailuresTotal: { add: vi.fn() },
			agentSessionStartsTotal: { add: vi.fn() },
			agentSessionEndsTotal: { add: vi.fn() },
			agentSessionsActive: { add: vi.fn() },
			agentDialDurationSeconds: { record: vi.fn() },
			agentSessionDurationSeconds: { record: vi.fn() },
		};
		vi.mocked(getInstruments).mockReturnValue(instruments as any);

		return instruments;
	}

	/** A duration counted from an upgrade made in this test: not negative, and not counted from the epoch. */
	function expectSecondsSinceUpgrade(seconds: number) {
		expect(seconds).toBeGreaterThanOrEqual(0);
		expect(seconds).toBeLessThan(60);
	}

	it('returns live session counts as JSON on GET /status', () => {
		(sessionManager.getStats as any).mockReturnValue({ active: 2, detached: 1 });
		const res = makeMockRes();

		requestHandler({ url: '/status', method: 'GET', headers: {} }, res);

		expect(res.writeHead).toHaveBeenCalledWith(200, { 'Content-Type': 'application/json' });
		expect(res.end).toHaveBeenCalledWith(JSON.stringify({ active: 2, detached: 1, agents: 0 }));
	});

	it('counts an open /agent session on GET /status until it closes', async () => {
		(sessionManager.getStats as any).mockReturnValue({ active: 0, detached: 0 });
		const original = {
			enableAgent: (mockedConfig as any).enableAgent,
			agent: (mockedConfig as any).agent,
			handleUpgrade: wss.handleUpgrade,
		};
		(mockedConfig as any).enableAgent = true;
		(mockedConfig as any).agent = {
			sharedSecret: '',
			allowUnauthenticated: true,
			allowEndpointParam: true,
			requireWss: true,
			allowedHosts: [],
			deniedHosts: [],
			allowedPorts: [],
			dialTimeoutMs: 10000,
			allowPrivateEndpoints: true, // skips the endpoint guard's DNS lookup
			paceLeadMs: 0,
		};
		wss.handleUpgrade = (_req: unknown, _socket: unknown, _head: unknown, done: (ws: unknown) => void) => done(makeMockWs());
		mockAgentInstruments();
		agentSessions.length = 0;

		try {
			upgradeHandler(
				{ url: '/agent?sessionId=s1&endpoint=wss://agent.example/ws', method: 'GET', headers: { host: 'localhost' } },
				{ write: vi.fn(), destroy: vi.fn() },
				Buffer.alloc(0),
			);
			await vi.waitFor(() => expect(agentSessions).toHaveLength(1));
			expect(statusCounts()).toEqual({ active: 0, detached: 0, agents: 1 });

			agentSessions[0].handlers.closed();
			expect(statusCounts()).toEqual({ active: 0, detached: 0, agents: 0 });
		} finally {
			// Idempotent: leaves no session counted for later tests if an assertion above failed.
			agentSessions.forEach((session) => session.handlers.closed?.());
			(mockedConfig as any).enableAgent = original.enableAgent;
			(mockedConfig as any).agent = original.agent;
			wss.handleUpgrade = original.handleUpgrade;
		}
	});

	describe('the limits on the /agent dial', () => {
		/**
		 * Upgrades /agent for `endpoint` (the dev parameter) under the given agent settings, runs `check` with the
		 * bridge socket the upgrade was answered with, and puts the config back.
		 */
		async function upgradeAgent(agent: Record<string, unknown>, endpoint: string, check: (bridgeWs: ReturnType<typeof makeMockWs>) => Promise<void>) {
			const original = {
				enableAgent: (mockedConfig as any).enableAgent,
				agent: (mockedConfig as any).agent,
				handleUpgrade: wss.handleUpgrade,
			};
			(mockedConfig as any).enableAgent = true;
			(mockedConfig as any).agent = {
				sharedSecret: '',
				allowUnauthenticated: true,
				allowEndpointParam: true,
				requireWss: true,
				allowedHosts: [],
				deniedHosts: [],
				allowedPorts: [],
				dialTimeoutMs: 10000,
				allowPrivateEndpoints: true, // skips the endpoint guard's DNS lookup
				paceLeadMs: 0,
				...agent,
			};
			const bridgeWs = makeMockWs();
			wss.handleUpgrade = (_req: unknown, _socket: unknown, _head: unknown, done: (ws: unknown) => void) => done(bridgeWs);
			mockAgentInstruments();
			agentSessions.length = 0;

			try {
				upgradeHandler(
					{ url: `/agent?sessionId=s1&endpoint=${encodeURIComponent(endpoint)}`, method: 'GET', headers: { host: 'localhost' } },
					{ write: vi.fn(), destroy: vi.fn() },
					Buffer.alloc(0),
				);
				await check(bridgeWs);
			} finally {
				agentSessions.forEach((session) => session.handlers.closed?.());
				(mockedConfig as any).enableAgent = original.enableAgent;
				(mockedConfig as any).agent = original.agent;
				wss.handleUpgrade = original.handleUpgrade;
			}
		}

		it('gives the endpoint socket the dial timeout as its deadline to open, and logs when it passes', async () => {
			await upgradeAgent({ dialTimeoutMs: 4321 }, 'wss://agent.example/ws', async () => {
				await vi.waitFor(() => expect(agentSessions).toHaveLength(1));

				agentSessions[0].options.createEndpointWebSocket('wss://agent.example/ws');

				expect(openEndpointSocket).toHaveBeenCalledWith('wss://agent.example/ws', expect.any(Object), 4321, expect.any(Function));
				// `ws`'s own timeout counts idle time only, so it is not what bounds the dial.
				expect(vi.mocked(openEndpointSocket).mock.calls[0][1]).not.toHaveProperty('handshakeTimeout');

				vi.mocked(openEndpointSocket).mock.calls[0][3]();

				expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('endpoint did not open within 4321 ms'));
			});
		});

		it('closes the bridge leg with the terminal code for a port outside the list, naming the port, and dials nothing', async () => {
			await upgradeAgent({ allowedPorts: [443] }, 'wss://agent.example:8443/ws', async (bridgeWs) => {
				await vi.waitFor(() => expect(bridgeWs.close).toHaveBeenCalled());

				expect(bridgeWs.close).toHaveBeenCalledWith(4002, 'Agent endpoint port 8443 is not in the configured port list (host=agent.example)');
				expect(agentSessions).toHaveLength(0);
			});
		});

		it('dials an endpoint without a port when the list has 443', async () => {
			await upgradeAgent({ allowedPorts: [443] }, 'wss://agent.example/ws', async (bridgeWs) => {
				await vi.waitFor(() => expect(agentSessions).toHaveLength(1));

				expect(bridgeWs.close).not.toHaveBeenCalled();
			});
		});

		it('closes the bridge leg for a denied host that the allowlist accepts as for an unreachable one, and logs the cause', async () => {
			await upgradeAgent({ allowedHosts: ['agent.example'], deniedHosts: ['agent.example'] }, 'wss://agent.example/ws', async (bridgeWs) => {
				await vi.waitFor(() => expect(bridgeWs.close).toHaveBeenCalled());

				// Neither the list nor the host is named in what leaves the relay.
				expect(bridgeWs.close).toHaveBeenCalledWith(4002, 'endpoint unreachable');
				expect(agentSessions).toHaveLength(0);
				expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('endpoint host is in AGENT_DENIED_HOSTS (host=agent.example)'));
			});
		});

		it('answers a denied host as any other host where the port list or the allowlist refuses it first', async () => {
			await upgradeAgent({ deniedHosts: ['agent.example'], allowedPorts: [443] }, 'wss://agent.example:8443/ws', async (bridgeWs) => {
				await vi.waitFor(() => expect(bridgeWs.close).toHaveBeenCalled());

				expect(bridgeWs.close).toHaveBeenCalledWith(4002, 'Agent endpoint port 8443 is not in the configured port list (host=agent.example)');
				expect(agentSessions).toHaveLength(0);
			});
			await upgradeAgent({ deniedHosts: ['agent.example'], allowedHosts: ['other.example'] }, 'wss://agent.example/ws', async (bridgeWs) => {
				await vi.waitFor(() => expect(bridgeWs.close).toHaveBeenCalled());

				expect(bridgeWs.close).toHaveBeenCalledWith(4002, 'Agent endpoint host is not in the configured allowlist (host=agent.example)');
				expect(agentSessions).toHaveLength(0);
			});
		});

		it('refuses a denied address in its IPv4-mapped IPv6 spelling, private endpoints allowed or not', async () => {
			for (const allowPrivateEndpoints of [true, false]) {
				await upgradeAgent({ deniedHosts: ['203.0.113.5'], allowPrivateEndpoints }, 'wss://[::ffff:203.0.113.5]/ws', async (bridgeWs) => {
					await vi.waitFor(() => expect(bridgeWs.close).toHaveBeenCalled());

					expect(bridgeWs.close).toHaveBeenCalledWith(4002, 'endpoint unreachable');
					expect(agentSessions).toHaveLength(0);
				});
			}
		});

		it('closes the bridge leg with the terminal code for an endpoint URL with credentials, without repeating them', async () => {
			await upgradeAgent({}, 'wss://user:s3cret@agent.example/ws', async (bridgeWs) => {
				await vi.waitFor(() => expect(bridgeWs.close).toHaveBeenCalled());

				expect(bridgeWs.close).toHaveBeenCalledWith(4002, 'agent endpoint URL must not contain credentials (use endpoint.authorization)');
				expect(agentSessions).toHaveLength(0);
				expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain('s3cret');
			});
		});
	});

	it('still returns OK on GET /health', () => {
		const res = makeMockRes();

		requestHandler({ url: '/health', method: 'GET', headers: {} }, res);

		expect(res.writeHead).toHaveBeenCalledWith(200);
		expect(res.end).toHaveBeenCalledWith('OK');
	});

	describe('the failure code on an /agent status report', () => {
		/**
		 * Upgrades /agent for agent-1 with `endpoint` (the dev parameter) under the given agent settings, runs `check`,
		 * and puts the config back.
		 */
		async function upgradeAgent(
			endpoint: string,
			check: (bridgeWs: ReturnType<typeof makeMockWs>) => Promise<void>,
			agent: Record<string, unknown> = {},
		) {
			const original = {
				enableAgent: (mockedConfig as any).enableAgent,
				agent: (mockedConfig as any).agent,
				handleUpgrade: wss.handleUpgrade,
			};
			(mockedConfig as any).enableAgent = true;
			(mockedConfig as any).agent = {
				sharedSecret: '',
				allowUnauthenticated: true,
				allowEndpointParam: true,
				requireWss: true,
				allowedHosts: [],
				deniedHosts: [],
				allowedPorts: [],
				dialTimeoutMs: 10000,
				allowPrivateEndpoints: true, // skips the endpoint guard's DNS lookup
				paceLeadMs: 0,
				...agent,
			};
			const bridgeWs = makeMockWs();
			wss.handleUpgrade = (_req: unknown, _socket: unknown, _head: unknown, done: (ws: unknown) => void) => done(bridgeWs);
			mockAgentInstruments();
			agentSessions.length = 0;
			statusReports.length = 0;

			try {
				upgradeHandler(
					{
						url: `/agent?sessionId=s1&conference=room%40muc&agentId=agent-1&endpoint=${encodeURIComponent(endpoint)}`,
						method: 'GET',
						headers: { host: 'localhost' },
					},
					{ write: vi.fn(), destroy: vi.fn() },
					Buffer.alloc(0),
				);
				await check(bridgeWs);
			} finally {
				agentSessions.forEach((session) => session.handlers.closed?.());
				(mockedConfig as any).enableAgent = original.enableAgent;
				(mockedConfig as any).agent = original.agent;
				wss.handleUpgrade = original.handleUpgrade;
			}
		}

		it('passes on the code a session reports with its failure', async () => {
			await upgradeAgent('wss://agent.example/ws', async () => {
				await vi.waitFor(() => expect(agentSessions).toHaveLength(1));

				agentSessions[0].handlers.lifecycle({ state: 'failed', reason: 'endpoint refused: HTTP 401', code: 'endpoint_unavailable' });

				await vi.waitFor(() =>
					expect(statusReports).toEqual([['room@muc', 'agent-1', 'failed', 'endpoint refused: HTTP 401', 'endpoint_unavailable']]),
				);
			});
		});

		it('sends no code with a state other than failed', async () => {
			await upgradeAgent('wss://agent.example/ws', async () => {
				await vi.waitFor(() => expect(agentSessions).toHaveLength(1));

				agentSessions[0].handlers.lifecycle({ state: 'ended', reason: 'agent ended', code: 'protocol_violation' });

				await vi.waitFor(() => expect(statusReports).toEqual([['room@muc', 'agent-1', 'ended', 'agent ended']]));
			});
		});

		it('reports a dial config it cannot act on as invalid_config', async () => {
			await upgradeAgent('ws://agent.example/ws', async (bridgeWs) => {
				await vi.waitFor(() => expect(bridgeWs.close).toHaveBeenCalled());

				expect(statusReports).toEqual([['room@muc', 'agent-1', 'failed', expect.stringMatching(/must be wss/), 'invalid_config']]);
				expect(agentSessions).toHaveLength(0);
			});
		});

		it('reports an endpoint the guard refuses as invalid_config', async () => {
			const refused: Array<[string, Record<string, unknown>, RegExp]> = [
				['wss://other.example/ws', { allowedHosts: ['agents.example.com'] }, /allowlist/],
				['wss://10.0.0.5/ws', { allowPrivateEndpoints: false }, /non-public/],
				['wss://agent.example:8443/ws', { allowedPorts: [443] }, /port list/],
			];
			for (const [endpoint, agent, reason] of refused) {
				await upgradeAgent(
					endpoint,
					async (bridgeWs) => {
						await vi.waitFor(() => expect(bridgeWs.close).toHaveBeenCalled());

						expect(statusReports).toEqual([['room@muc', 'agent-1', 'failed', expect.stringMatching(reason), 'invalid_config']]);
						expect(agentSessions).toHaveLength(0);
					},
					agent,
				);
			}
		});

		it('reports a host with no address as endpoint_unavailable, as a failed dial is', async () => {
			await upgradeAgent(
				'wss://agent.invalid/ws',
				async (bridgeWs) => {
					await vi.waitFor(() => expect(bridgeWs.close).toHaveBeenCalled());

					const reason = 'Agent endpoint host could not be resolved (host=agent.invalid)';

					expect(statusReports).toEqual([['room@muc', 'agent-1', 'failed', reason, 'endpoint_unavailable']]);
					expect(agentSessions).toHaveLength(0);
				},
				{ allowPrivateEndpoints: false },
			);
		});

		it('reports a denied host as it does one that does not answer, code included', async () => {
			await upgradeAgent(
				'wss://agent.example/ws',
				async (bridgeWs) => {
					await vi.waitFor(() => expect(bridgeWs.close).toHaveBeenCalled());

					// The code of a failed dial: invalid_config here would tell the host is on the list.
					expect(statusReports).toEqual([['room@muc', 'agent-1', 'failed', 'endpoint unreachable', 'endpoint_unavailable']]);
					expect(agentSessions).toHaveLength(0);
				},
				{ deniedHosts: ['agent.example'] },
			);
		});
	});

	describe('the metrics and log lines of an /agent session', () => {
		/**
		 * Upgrades /agent for agent-1 in meeting m-1 with `endpoint` (the dev parameter) under the given agent settings,
		 * runs `check` with the instruments and the socket the upgrade was written to, and puts the config back.
		 * `dialConfigResult` is what the provisioning API answers when the dev parameter is off.
		 */
		async function upgradeAgent(
			endpoint: string,
			agent: Record<string, unknown>,
			check: (instruments: ReturnType<typeof mockAgentInstruments>, socket: { write: any; destroy: any }) => Promise<void>,
			enableAgent = true,
			dialConfigResult?: unknown,
		) {
			const original = {
				enableAgent: (mockedConfig as any).enableAgent,
				agent: (mockedConfig as any).agent,
				handleUpgrade: wss.handleUpgrade,
			};
			(mockedConfig as any).enableAgent = enableAgent;
			(mockedConfig as any).agent = {
				sharedSecret: '',
				allowUnauthenticated: true,
				allowEndpointParam: true,
				requireWss: true,
				allowedHosts: [],
				deniedHosts: [],
				allowedPorts: [],
				dialTimeoutMs: 10000,
				allowPrivateEndpoints: true, // skips the endpoint guard's DNS lookup
				paceLeadMs: 0,
				...agent,
			};
			wss.handleUpgrade = (_req: unknown, _socket: unknown, _head: unknown, done: (ws: unknown) => void) => done(makeMockWs());
			const instruments = mockAgentInstruments();
			const socket = { write: vi.fn(), destroy: vi.fn() };
			agentSessions.length = 0;
			dialConfig.result = dialConfigResult;

			try {
				upgradeHandler(
					{
						url: `/agent?conference=room%40muc&agentId=agent-1&meeting=m-1&endpoint=${encodeURIComponent(endpoint)}`,
						method: 'GET',
						headers: { host: 'localhost' },
					},
					socket,
					Buffer.alloc(0),
				);
				await check(instruments, socket);
			} finally {
				agentSessions.forEach((session) => session.handlers.closed?.('host_closed'));
				(mockedConfig as any).enableAgent = original.enableAgent;
				(mockedConfig as any).agent = original.agent;
				wss.handleUpgrade = original.handleUpgrade;
			}
		}

		it('counts a session when it starts, and its cause and length when it closes', async () => {
			await upgradeAgent('wss://agent.example/ws', {}, async (instruments) => {
				await vi.waitFor(() => expect(agentSessions).toHaveLength(1));

				expect(instruments.agentSessionStartsTotal.add.mock.calls).toEqual([[1, { fan_in: 'mix', encoding: 'audio/l16' }]]);
				expect(instruments.agentSessionsActive.add.mock.calls).toEqual([[1]]);
				expect(instruments.agentSessionEndsTotal.add).not.toHaveBeenCalled();

				agentSessions[0].handlers.closed('endpoint_lost');

				expect(instruments.agentSessionsActive.add.mock.calls).toEqual([[1], [-1]]);
				expect(instruments.agentSessionEndsTotal.add.mock.calls).toEqual([[1, { cause: 'endpoint_lost' }]]);
				expect(instruments.agentSessionDurationSeconds.record).toHaveBeenCalledTimes(1);
				expectSecondsSinceUpgrade(instruments.agentSessionDurationSeconds.record.mock.calls[0][0]);
				expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/session closed: cause=endpoint_lost duration=\d+\.\ds$/));
			});
		});

		it('records the time of the dial once the session is active', async () => {
			await upgradeAgent('wss://agent.example/ws', {}, async (instruments) => {
				await vi.waitFor(() => expect(agentSessions).toHaveLength(1));

				agentSessions[0].handlers.lifecycle({ state: 'active' });

				expect(instruments.agentDialDurationSeconds.record).toHaveBeenCalledTimes(1);
				expectSecondsSinceUpgrade(instruments.agentDialDurationSeconds.record.mock.calls[0][0]);
				expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/lifecycle active$/));
			});
		});

		it('records no dial time for a session whose dial fails', async () => {
			await upgradeAgent('wss://agent.example/ws', {}, async (instruments) => {
				await vi.waitFor(() => expect(agentSessions).toHaveLength(1));

				agentSessions[0].handlers.lifecycle({ state: 'failed', reason: 'endpoint unreachable', code: 'endpoint_unavailable' });

				expect(instruments.agentDialDurationSeconds.record).not.toHaveBeenCalled();
				// The code and not the reason: the reason is logged where the failure was decided.
				expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/lifecycle failed code=endpoint_unavailable$/));
			});
		});

		it('gives the session its id, and logs its lines under the agent and the start of that id', async () => {
			await upgradeAgent('wss://agent.example/ws', {}, async () => {
				await vi.waitFor(() => expect(agentSessions).toHaveLength(1));

				const { sessionId } = agentSessions[0].options;
				const prefix = `[agent-1 ${sessionId.slice(0, 8)}] `;

				expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
				expect(logger.info).toHaveBeenCalledWith(
					`${prefix}New /agent connection: session=${sessionId} meeting=m-1 fanIn=mix endpoint host=agent.example`,
				);

				agentSessions[0].handlers.error('socket hang up');

				expect(logger.error).toHaveBeenCalledWith(`${prefix}Agent session error (endpoint host=agent.example): socket hang up`);

				// The session's own lines (the proxy's, the mixer's) go through the logger of the runtime it is given.
				agentSessions[0].runtime.logger.warn('agent: endpoint WebSocket closed: code=1006');

				expect(logger.warn).toHaveBeenCalledWith(`${prefix}agent: endpoint WebSocket closed: code=1006`);
			});
		});

		it('counts a refused upgrade by its reason, and starts no session', async () => {
			const refused: Array<[Record<string, unknown>, boolean, string, string]> = [
				[{}, false, 'disabled', '404'],
				[{ sharedSecret: 's3cret' }, true, 'unauthorized', '401'],
				[{ allowUnauthenticated: false }, true, 'no_secret', '503'],
				// Without the dev endpoint parameter the dial config is asked of the provisioning API.
				[{ allowEndpointParam: false }, true, 'dial_config_unavailable', '400'],
			];
			for (const [agent, enableAgent, reason, status] of refused) {
				await upgradeAgent(
					'wss://agent.example/ws',
					agent,
					async (instruments, socket) => {
						await vi.waitFor(() => expect(socket.destroy).toHaveBeenCalled());

						expect(socket.write).toHaveBeenCalledWith(expect.stringContaining(`HTTP/1.1 ${status}`));
						expect(instruments.agentUpgradeRejectionsTotal.add.mock.calls).toEqual([[1, { reason }]]);
						expect(instruments.agentSessionStartsTotal.add).not.toHaveBeenCalled();
						expect(agentSessions).toHaveLength(0);
					},
					enableAgent,
				);
			}
		});

		it('counts a dial it fails for good with the code it reports for the agent', async () => {
			const failed: Array<[string, Record<string, unknown>, { reason: string; code: string }]> = [
				['ws://agent.example/ws', {}, { reason: 'config', code: 'invalid_config' }],
				['wss://agent.example:8443/ws', { allowedPorts: [443] }, { reason: 'ssrf', code: 'invalid_config' }],
				['wss://agent.example/ws', { deniedHosts: ['agent.example'] }, { reason: 'ssrf', code: 'endpoint_unavailable' }],
			];
			for (const [endpoint, agent, labels] of failed) {
				await upgradeAgent(endpoint, agent, async (instruments) => {
					await vi.waitFor(() => expect(instruments.agentDialFailuresTotal.add).toHaveBeenCalled());

					expect(instruments.agentDialFailuresTotal.add.mock.calls).toEqual([[1, labels]]);
					expect(instruments.agentSessionStartsTotal.add).not.toHaveBeenCalled();
				});
			}
		});

		it('counts a failure it does not report, as for an agent that no longer exists, under no code', async () => {
			const check = async (instruments: ReturnType<typeof mockAgentInstruments>) => {
				await vi.waitFor(() => expect(instruments.agentDialFailuresTotal.add).toHaveBeenCalled());

				expect(instruments.agentDialFailuresTotal.add.mock.calls).toEqual([[1, { reason: 'config', code: 'none' }]]);
				expect(statusReports).toEqual([]);
			};

			statusReports.length = 0;
			await upgradeAgent('wss://agent.example/ws', { allowEndpointParam: false }, check, true, { status: 'gone' });
		});
	});
});
