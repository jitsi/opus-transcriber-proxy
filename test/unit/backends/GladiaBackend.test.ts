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
 * Tests for GladiaBackend module
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GladiaBackend } from '../../../src/backends/GladiaBackend';
import type { BackendConfig } from '../../../src/backends/TranscriptionBackend';
import { writeMetric } from '../../../src/metrics';
import logger from '../../../src/logger';
import { config } from '../../../src/config';

// The last WsWebSocket instance created by the ws mock. Module scope so the
// (hoisted) vi.mock factory can reference it.
let lastWsInstance: any = null;

vi.mock('ws', () => {
	class MockWs {
		public readyState = 0; // CONNECTING
		public sent: any[] = [];
		public closeCode?: number;
		private listeners: Map<string, Set<Function>> = new Map();

		constructor(public url: string) {
			lastWsInstance = this;
		}

		addEventListener(event: string, handler: Function): void {
			if (!this.listeners.has(event)) this.listeners.set(event, new Set());
			this.listeners.get(event)!.add(handler);
		}

		send(data: any): void {
			this.sent.push(data);
		}

		close(code?: number): void {
			this.closeCode = code;
			// Like ws: closing a socket that is still connecting emits 'error', then 'close'
			if (this.readyState === 0) {
				this.readyState = 3;
				this.trigger('error', { message: 'WebSocket was closed before the connection was established' });
				this.trigger('close', { code: 1006, reason: '', wasClean: false });
			}
			this.readyState = 3;
		}

		trigger(event: string, data: any): void {
			this.listeners.get(event)?.forEach((fn) => fn(data));
		}

		simulateOpen(): void {
			this.readyState = 1;
			this.trigger('open', {});
		}
		simulateMessage(data: any): void {
			this.trigger('message', { data: JSON.stringify(data) });
		}
	}

	return { default: MockWs };
});

vi.mock('../../../src/logger', () => ({
	default: {
		info: vi.fn(),
		error: vi.fn(),
		warn: vi.fn(),
		debug: vi.fn(),
	},
}));

vi.mock('../../../src/metrics', () => ({
	writeMetric: vi.fn(),
}));

vi.mock('../../../src/config', () => ({
	config: {
		gladia: {
			apiKey: 'test-gladia-key',
			apiUrl: 'https://eu.api.gladia.io',
			model: 'solaria-3',
			languages: [],
			endpointing: 0.3,
		},
	},
}));

const participantInfo = { id: 'participant-1' };
const SESSION_URL = 'wss://eu.api.gladia.io/v2/live?token=secret-token';

function stubSession(body: any = { id: 'session-1', url: SESSION_URL }, status = 201) {
	const fetchMock = vi.fn(async (_url: string, _init: any) => Response.json(body, { status }));
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
}

function createBackend() {
	const backend = new GladiaBackend('tag-1', participantInfo);
	const callbacks = { interim: vi.fn(), final: vi.fn(), error: vi.fn(), closed: vi.fn() };
	backend.onInterimTranscription = callbacks.interim;
	backend.onCompleteTranscription = callbacks.final;
	backend.onError = callbacks.error;
	backend.onClosed = callbacks.closed;
	return { backend, ...callbacks };
}

async function connectBackend(cfg: BackendConfig = {}) {
	const created = createBackend();
	const connected = created.backend.connect(cfg);
	await vi.waitFor(() => expect(lastWsInstance).not.toBeNull());
	const ws = lastWsInstance;
	ws.simulateOpen();
	await connected;
	return { ...created, ws };
}

function transcript(id: string, text: string, isFinal: boolean, language = 'en') {
	return { type: 'transcript', data: { id, is_final: isFinal, utterance: { text, language, start: 0, end: 1 } } };
}

describe('GladiaBackend', () => {
	let fetchMock: ReturnType<typeof stubSession>;

	beforeEach(() => {
		vi.clearAllMocks();
		lastWsInstance = null;
		(config.gladia as any).languages = [];
		fetchMock = stubSession();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	describe('connect', () => {
		it('creates a session with the key, then opens the URL it returns', async () => {
			const { backend, ws } = await connectBackend();

			const [url, init] = fetchMock.mock.calls[0];
			expect(url).toBe('https://eu.api.gladia.io/v2/live');
			expect(init.headers['x-gladia-key']).toBe('test-gladia-key');
			expect(JSON.parse(init.body)).toMatchObject({
				model: 'solaria-3',
				encoding: 'wav/pcm',
				sample_rate: 16000,
				bit_depth: 16,
				channels: 1,
				endpointing: 0.3,
				messages_config: { receive_partial_transcripts: true, receive_acknowledgments: false },
			});
			expect(ws.url).toBe(SESSION_URL);
			expect(backend.getStatus()).toBe('connected');
		});

		it('detects the language unless one is given', async () => {
			await connectBackend();
			expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty('language_config');
		});

		it('sends the language of the connection as a two-letter code, before the configured ones', async () => {
			(config.gladia as any).languages = ['fr', 'de'];
			await connectBackend({ language: 'en-US' });
			expect(JSON.parse(fetchMock.mock.calls[0][1].body).language_config).toEqual({ languages: ['en'], code_switching: false });
		});

		it('switches between several configured languages', async () => {
			(config.gladia as any).languages = ['fr', 'en'];
			await connectBackend();
			expect(JSON.parse(fetchMock.mock.calls[0][1].body).language_config).toEqual({ languages: ['fr', 'en'], code_switching: true });
		});

		it('fails with the reason when Gladia refuses the session', async () => {
			stubSession({ message: 'Too many concurrent sessions' }, 429);
			const { backend, error } = createBackend();

			await expect(backend.connect({})).rejects.toThrow('HTTP 429 Too many concurrent sessions');

			expect(error).toHaveBeenCalledExactlyOnceWith('connection_failed', expect.stringContaining('429'));
			expect(writeMetric).toHaveBeenCalledWith(
				undefined,
				expect.objectContaining({ name: 'gladia_api_error', errorType: 'connection_failed' }),
			);
			expect(backend.getStatus()).toBe('failed');
			expect(lastWsInstance).toBeNull();
		});

		it('reports a failed handshake once', async () => {
			const { backend, error, closed } = createBackend();
			const connected = backend.connect({});
			await vi.waitFor(() => expect(lastWsInstance).not.toBeNull());
			lastWsInstance.trigger('error', { message: 'Unexpected server response: 503' });
			lastWsInstance.trigger('close', { code: 1006, reason: '', wasClean: false });

			await expect(connected).rejects.toThrow('503');
			expect(error).toHaveBeenCalledTimes(1);
			expect(closed).not.toHaveBeenCalled();
			expect(backend.getStatus()).toBe('failed');
		});

		it('stops without an error when it is closed while the session is created', async () => {
			vi.stubGlobal(
				'fetch',
				(_url: string, init: any) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))),
			);
			const { backend, error } = createBackend();
			const connected = backend.connect({});
			backend.close();

			await expect(connected).rejects.toThrow();
			expect(lastWsInstance).toBeNull();
			expect(error).not.toHaveBeenCalled();
			expect(backend.getStatus()).toBe('closed');
		});

		it('stops without an error when it is closed during the handshake', async () => {
			const { backend, error, closed } = createBackend();
			const connected = backend.connect({});
			await vi.waitFor(() => expect(lastWsInstance).not.toBeNull());
			backend.close();

			await expect(connected).rejects.toThrow();
			expect(error).not.toHaveBeenCalled();
			expect(closed).not.toHaveBeenCalled();
		});

		it('never logs the session URL, which carries a token', async () => {
			await connectBackend();
			const logged = [logger.info, logger.debug, logger.warn, logger.error].flatMap((fn) => vi.mocked(fn).mock.calls);
			expect(logged.length).toBeGreaterThan(0);
			expect(JSON.stringify(logged)).not.toContain('secret-token');
		});
	});

	describe('audio', () => {
		it('asks for 16 kHz PCM whatever the input', () => {
			const { backend } = createBackend();
			expect(backend.getDesiredAudioFormat({ encoding: 'opus', sampleRate: 48000 })).toEqual({ encoding: 'l16', sampleRate: 16000 });
		});

		it('sends audio as binary frames', async () => {
			const { backend, ws } = await connectBackend();
			const pcm = Buffer.from([1, 2, 3, 4]);
			await backend.sendAudio(pcm.toString('base64'));
			expect(ws.sent).toEqual([pcm]);
		});

		it('refuses audio before it is connected', async () => {
			await expect(createBackend().backend.sendAudio('AAAA')).rejects.toThrow('connection not ready');
		});

		it('forceCommit sends silence longer than the endpointing', async () => {
			const { backend, ws } = await connectBackend();
			backend.forceCommit();
			expect(ws.sent).toHaveLength(1);
			expect(ws.sent[0]).toEqual(Buffer.alloc(0.6 * 16000 * 2));
			expect(backend.getStatus()).toBe('connected');
		});
	});

	describe('transcripts', () => {
		it('reports interims and the final of an utterance under one message id', async () => {
			const { ws, interim, final } = await connectBackend();
			ws.simulateMessage(transcript('00_00000000', ' Hello', false));
			ws.simulateMessage(transcript('00_00000000', ' Hello everyone.', true));
			ws.simulateMessage(transcript('00_00000001', ' Bye.', true));

			expect(interim).toHaveBeenCalledTimes(1);
			expect(final).toHaveBeenCalledTimes(2);
			const [[first], [second]] = [final.mock.calls[0], final.mock.calls[1]];
			expect(first).toMatchObject({
				transcript: [{ text: 'Hello everyone.' }],
				is_interim: false,
				language: 'en',
				participant: participantInfo,
			});
			expect(first.message_id).toBe(interim.mock.calls[0][0].message_id);
			expect(second.message_id).not.toBe(first.message_id);
		});

		it('ignores an empty transcript', async () => {
			const { ws, interim, final } = await connectBackend();
			ws.simulateMessage(transcript('00_00000000', ' ', false));
			ws.simulateMessage(transcript('00_00000000', '', true));
			expect(interim).not.toHaveBeenCalled();
			expect(final).not.toHaveBeenCalled();
		});

		it('turns the last interim into a final when Gladia closes the connection', async () => {
			const { backend, ws, final, closed, error } = await connectBackend();
			ws.simulateMessage(transcript('00_00000000', 'Hello every', false));
			ws.trigger('close', { code: 1000, reason: '', wasClean: true });

			expect(final).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ transcript: [{ text: 'Hello every' }], is_interim: false }));
			expect(closed).toHaveBeenCalledTimes(1);
			expect(error).not.toHaveBeenCalled();
			expect(backend.getStatus()).toBe('closed');
		});
	});

	describe('errors and close', () => {
		it('reports an error message from Gladia and closes', async () => {
			const { backend, ws, error, closed } = await connectBackend();
			ws.simulateMessage({ type: 'error', data: { message: 'Internal error' } });
			expect(error).toHaveBeenCalledExactlyOnceWith('api_error', 'Internal error');
			expect(closed).not.toHaveBeenCalled();
			expect(backend.getStatus()).toBe('failed');
		});

		it('reports a broken connection once', async () => {
			const { ws, error, closed } = await connectBackend();
			ws.trigger('error', { message: 'ECONNRESET' });
			ws.trigger('close', { code: 1006, reason: '', wasClean: false });
			expect(error).toHaveBeenCalledExactlyOnceWith('websocket_error', 'WebSocket connection error');
			expect(closed).not.toHaveBeenCalled();
		});

		it('survives a message that is not JSON', async () => {
			const { backend, ws } = await connectBackend();
			ws.trigger('message', { data: 'oops' });
			expect(backend.getStatus()).toBe('connected');
		});

		it('closes with 1000, so that the session ends at Gladia, and drops later messages', async () => {
			const { backend, ws, final } = await connectBackend();
			backend.close();
			expect(ws.closeCode).toBe(1000);
			ws.simulateMessage(transcript('00_00000000', 'late', true));
			expect(final).not.toHaveBeenCalled();
		});
	});
});
