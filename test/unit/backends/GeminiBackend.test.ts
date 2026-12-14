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
 * Tests for GeminiBackend (gemini-transcribe-live-1 over the Live API).
 * The server messages in these tests have the shapes that the live API sends.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GeminiBackend } from '../../../src/backends/GeminiBackend';
import logger from '../../../src/logger';
import { config } from '../../../src/config';
import { writeMetric } from '../../../src/metrics';
import { mockGlobalWebSocket, type MockWebSocketInstance } from '../../helpers/websocket-mock';
import type { TranscriptionMessage } from '../../../src/transcriberproxy';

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
		gemini: {
			apiKey: 'test-gemini-key',
			model: 'gemini-transcribe-live-1',
			languageCodes: [] as string[],
			customVocabulary: [] as string[],
			rotateAfterMs: 480_000,
		},
	},
}));

const ROTATE = 480_000;

const interim = (text: string) => JSON.stringify({ serverContent: { interimInputTranscription: { text } } });
const final = (text: string, languageCode = 'en') => JSON.stringify({ serverContent: { inputTranscription: { text, languageCode } } });
const activity = (type: 'ACTIVITY_START' | 'ACTIVITY_END') =>
	JSON.stringify({ serverContent: {}, voiceActivity: { type, audioOffset: '1s' } });
const goAway = () => JSON.stringify({ goAway: { timeLeft: '10s' } });

/** The errorType values of the gemini_api_error metric, in order. */
const errorTypes = () =>
	vi
		.mocked(writeMetric)
		.mock.calls.filter(([, m]) => m.name === 'gemini_api_error')
		.map(([, m]) => (m as { errorType?: string }).errorType);
const rotations = () => vi.mocked(writeMetric).mock.calls.filter(([, m]) => m.name === 'gemini_connection_rotated').length;

describe('GeminiBackend', () => {
	let mockWsManager: { mockWs: MockWebSocketInstance; unmock: () => void };

	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
		mockWsManager = mockGlobalWebSocket();
		config.gemini.languageCodes = [];
		config.gemini.customVocabulary = [];
		config.gemini.rotateAfterMs = ROTATE;
	});

	afterEach(() => {
		mockWsManager.unmock();
		vi.useRealTimers();
	});

	/** Lets the async message handler run. */
	const flush = () => vi.advanceTimersByTimeAsync(0);

	async function connected(language?: string) {
		const backend = new GeminiBackend('test-tag', { id: 'participant-1' });
		const onInterim = vi.fn<(m: TranscriptionMessage) => void>();
		const onFinal = vi.fn<(m: TranscriptionMessage) => void>();
		const onClosed = vi.fn();
		backend.onInterimTranscription = onInterim;
		backend.onCompleteTranscription = onFinal;
		backend.onClosed = onClosed;
		const p = backend.connect({ language });
		const ws = mockWsManager.mockWs;
		ws.simulateOpen();
		ws.simulateMessage(JSON.stringify({ setupComplete: {} }));
		await p;
		ws.clearSentMessages();
		return { backend, ws, onInterim, onFinal, onClosed };
	}

	const sent = (ws: MockWebSocketInstance) => ws.getSentMessages().map((m) => JSON.parse(m));

	/** Opens the newest mock connection and confirms its setup. */
	async function confirmSetup(): Promise<MockWebSocketInstance> {
		const ws = mockWsManager.mockWs;
		ws.simulateOpen();
		ws.simulateMessage(JSON.stringify({ setupComplete: {} }));
		await flush();
		ws.clearSentMessages();
		return ws;
	}

	describe('connect', () => {
		it('sends a transcription setup for gemini-transcribe-live-1, with automatic language detection', async () => {
			const backend = new GeminiBackend('test-tag', { id: 'participant-1' });
			const p = backend.connect({});
			const ws = mockWsManager.mockWs;
			ws.simulateOpen();

			expect(ws.url).toContain('wss://generativelanguage.googleapis.com/ws/');
			expect(ws.url).toContain('key=test-gemini-key');
			expect(sent(ws)).toEqual([
				{
					setup: {
						model: 'models/gemini-transcribe-live-1',
						generationConfig: { responseModalities: ['TEXT'] },
						inputAudioTranscription: {},
					},
				},
			]);
			expect(backend.getStatus()).toBe('pending');

			ws.simulateMessage(JSON.stringify({ setupComplete: {} }));
			await p;
			expect(backend.getStatus()).toBe('connected');
		});

		it('passes the per-connection language, else the configured codes, and the custom vocabulary', async () => {
			config.gemini.languageCodes = ['en-US', 'bg-BG'];
			config.gemini.customVocabulary = ['Jitsi', 'jicofo'];

			const a = new GeminiBackend('a', { id: 'p' });
			void a.connect({});
			mockWsManager.mockWs.simulateOpen();
			expect(sent(mockWsManager.mockWs)[0].setup.inputAudioTranscription).toEqual({
				languageCodes: ['en-US', 'bg-BG'],
				customVocabulary: ['Jitsi', 'jicofo'],
			});
			a.close();

			const b = new GeminiBackend('b', { id: 'p' });
			void b.connect({ language: 'bg-BG' });
			mockWsManager.mockWs.simulateOpen();
			expect(sent(mockWsManager.mockWs)[0].setup.inputAudioTranscription.languageCodes).toEqual(['bg-BG']);
			b.close();
		});

		it('encodes the API key in the URL', async () => {
			config.gemini.apiKey = 'a#b&c';
			try {
				const backend = new GeminiBackend('test-tag', { id: 'p' });
				void backend.connect({});
				expect(mockWsManager.mockWs.url).toMatch(/\?key=a%23b%26c$/);
				backend.close();
			} finally {
				config.gemini.apiKey = 'test-gemini-key';
			}
		});

		it('keeps the API key out of the logs', async () => {
			await connected();
			const logged = [logger.debug, logger.info, logger.warn, logger.error].flatMap((fn) => vi.mocked(fn).mock.calls.flat().map(String));
			expect(logged.join('\n')).not.toContain('test-gemini-key');
		});

		it('rejects when the server closes the connection before setupComplete', async () => {
			const backend = new GeminiBackend('test-tag', { id: 'participant-1' });
			const p = backend.connect({});
			mockWsManager.mockWs.simulateOpen();
			mockWsManager.mockWs.simulateClose(1008, 'models/x is not found');
			await expect(p).rejects.toThrow(/closed during setup.*1008/);
			expect(backend.getStatus()).toBe('failed');
		});

		it('rejects without onClosed when the connection fails with an error and then a close', async () => {
			const backend = new GeminiBackend('test-tag', { id: 'participant-1' });
			const onClosed = vi.fn();
			backend.onClosed = onClosed;
			const p = backend.connect({});
			const rejected = expect(p).rejects.toThrow(/WebSocket error/);
			const ws = mockWsManager.mockWs;
			ws.simulateError('');
			ws.simulateClose(1006, '', false);
			await rejected;
			await flush();
			expect(onClosed).not.toHaveBeenCalled();
			expect(backend.getStatus()).toBe('failed');
			expect(errorTypes()).toEqual(['websocket_error']);
		});

		it('rejects on an API error frame during setup', async () => {
			const backend = new GeminiBackend('test-tag', { id: 'participant-1' });
			const p = backend.connect({});
			const ws = mockWsManager.mockWs;
			ws.simulateOpen();
			ws.simulateMessage(JSON.stringify({ error: { code: 400, message: 'Invalid model' } }));
			await expect(p).rejects.toThrow('Invalid model');
			expect(backend.getStatus()).toBe('failed');
			await flush();
			expect(ws.readyState).toBe(3);
		});

		it('rejects when the setup is not confirmed within 10 s', async () => {
			const backend = new GeminiBackend('test-tag', { id: 'participant-1' });
			const p = backend.connect({});
			const rejected = expect(p).rejects.toThrow(/not confirmed within 10000 ms/);
			const ws = mockWsManager.mockWs;
			ws.simulateOpen();
			await vi.advanceTimersByTimeAsync(10_000);
			await rejected;
			await vi.advanceTimersByTimeAsync(1); // the mock fires its close event on the next turn
			expect(backend.getStatus()).toBe('failed');
			expect(ws.readyState).toBe(3);
		});

		it('rejects when close() runs during the setup', async () => {
			const backend = new GeminiBackend('test-tag', { id: 'participant-1' });
			const p = backend.connect({});
			mockWsManager.mockWs.simulateOpen();
			const rejected = expect(p).rejects.toThrow(/closed during setup/);
			backend.close();
			await flush();
			await rejected;
			expect(backend.getStatus()).toBe('closed');
		});

		it('throws when no API key is configured', async () => {
			config.gemini.apiKey = '';
			try {
				await expect(new GeminiBackend('test-tag', { id: 'p' }).connect({})).rejects.toThrow('GEMINI_API_KEY not configured');
			} finally {
				config.gemini.apiKey = 'test-gemini-key';
			}
		});
	});

	describe('audio', () => {
		it('sends 16 kHz PCM as realtimeInput.audio', async () => {
			const { backend, ws } = await connected();
			await backend.sendAudio('AAAA');
			expect(sent(ws)).toEqual([{ realtimeInput: { audio: { data: 'AAAA', mimeType: 'audio/pcm;rate=16000' } } }]);
			expect(backend.getDesiredAudioFormat({ encoding: 'opus' } as any)).toEqual({ encoding: 'l16', sampleRate: 16000 });
		});

		it('refuses audio before the setup is complete', async () => {
			const backend = new GeminiBackend('test-tag', { id: 'participant-1' });
			void backend.connect({});
			mockWsManager.mockWs.simulateOpen();
			await expect(backend.sendAudio('AAAA')).rejects.toThrow('not ready');
		});

		it('forceCommit sends audioStreamEnd', async () => {
			const { backend, ws } = await connected();
			backend.forceCommit();
			expect(sent(ws)).toEqual([{ realtimeInput: { audioStreamEnd: true } }]);
		});
	});

	describe('transcripts', () => {
		it('emits interims and the final of one utterance with the same message_id, and the language on the final', async () => {
			const { ws, onInterim, onFinal } = await connected();
			ws.simulateMessage(activity('ACTIVITY_START'));
			ws.simulateMessage(interim('Oops, I'));
			ws.simulateMessage(interim('Oops, I hijacked myself'));
			ws.simulateMessage(final('Oops, I hijacked myself.', 'en'));
			ws.simulateMessage(JSON.stringify({ serverContent: { generationComplete: true } }));
			ws.simulateMessage(activity('ACTIVITY_END'));
			ws.simulateMessage(interim('Добро'));
			ws.simulateMessage(final('Добро утро.', 'bg'));
			await flush();

			expect(onInterim.mock.calls.map(([m]) => m.transcript[0].text)).toEqual(['Oops, I', 'Oops, I hijacked myself', 'Добро']);
			expect(onInterim.mock.calls.every(([m]) => m.is_interim)).toBe(true);
			expect(onFinal).toHaveBeenCalledTimes(2);
			const [first, second] = onFinal.mock.calls.map(([m]) => m);
			expect(first).toMatchObject({ transcript: [{ text: 'Oops, I hijacked myself.' }], is_interim: false, language: 'en' });
			expect(second).toMatchObject({ transcript: [{ text: 'Добро утро.' }], language: 'bg' });
			expect(first.message_id).toBe(onInterim.mock.calls[0][0].message_id);
			expect(onInterim.mock.calls[1][0].message_id).toBe(first.message_id);
			expect(second.message_id).toBe(onInterim.mock.calls[2][0].message_id);
			expect(second.message_id).not.toBe(first.message_id);
			expect(first.participant).toEqual({ id: 'participant-1' });
		});

		it('handles frames in order when an earlier frame needs async decoding', async () => {
			const { ws, onInterim, onFinal } = await connected();
			const order: string[] = [];
			onInterim.mockImplementation(() => order.push('interim'));
			onFinal.mockImplementation(() => order.push('final'));
			ws.simulateMessage(new Blob([interim('one')]));
			ws.simulateMessage(new TextEncoder().encode(final('one two')).buffer);
			await flush();
			expect(order).toEqual(['interim', 'final']);
		});

		it('drops empty finals', async () => {
			const { ws, onFinal } = await connected();
			ws.simulateMessage(final('  '));
			await flush();
			expect(onFinal).not.toHaveBeenCalled();
		});

		it('sends the last interim as the final when the final is empty', async () => {
			const { ws, onInterim, onFinal } = await connected();
			ws.simulateMessage(interim('hello there'));
			ws.simulateMessage(final(''));
			await flush();
			expect(onFinal).toHaveBeenCalledTimes(1);
			expect(onFinal.mock.calls[0][0].transcript[0].text).toBe('hello there');
			expect(onFinal.mock.calls[0][0].message_id).toBe(onInterim.mock.calls[0][0].message_id);
			expect(errorTypes()).toEqual(['final_missing']);
		});

		it('logs the error name of a failing callback at error level, and its message only at debug', async () => {
			const { backend, ws } = await connected();
			backend.onCompleteTranscription = () => {
				throw new TypeError('cannot use "secret words"');
			};
			ws.simulateMessage(final('secret words'));
			await flush();
			const errors = vi
				.mocked(logger.error)
				.mock.calls.map((c) => String(c[0]))
				.join('\n');
			expect(errors).toContain('TypeError');
			expect(errors).not.toContain('secret words');
			expect(errorTypes()).toEqual(['handler_exception']);
		});

		it('does not log the text of a parse error for a frame that is not JSON', async () => {
			const { ws } = await connected();
			ws.simulateMessage('she said it was fine');
			await flush();
			const logged = vi
				.mocked(logger.error)
				.mock.calls.map((args) => args.map(String).join(' '))
				.join('\n');
			expect(logged).toContain('Failed to parse Gemini message as JSON');
			expect(logged).not.toContain('she said');
		});
	});

	describe('close', () => {
		it('reports onClosed when the server closes the active connection', async () => {
			const { backend, ws, onClosed } = await connected();
			ws.simulateClose(1011, 'internal');
			expect(onClosed).toHaveBeenCalledTimes(1);
			expect(backend.getStatus()).toBe('failed');
			expect(errorTypes()).toEqual(['closed']);
		});

		it('sends the last interim as the final when the server closes the active connection', async () => {
			const { ws, onFinal, onClosed } = await connected();
			ws.simulateMessage(interim('half a sen'));
			await flush();
			ws.simulateClose(1011, 'internal');
			expect(onFinal).toHaveBeenCalledTimes(1);
			expect(onFinal.mock.calls[0][0].transcript[0].text).toBe('half a sen');
			expect(onClosed).toHaveBeenCalledTimes(1);
		});

		it('close() closes the connection, does not report onClosed and is idempotent', async () => {
			const { backend, ws, onClosed } = await connected();
			backend.close();
			backend.close();
			await vi.advanceTimersByTimeAsync(10);
			expect(backend.getStatus()).toBe('closed');
			expect(ws.readyState).toBe(3);
			expect(onClosed).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(0);
		});

		it('reports an API error frame on the connection in use through onError', async () => {
			const { backend, ws } = await connected();
			const onError = vi.fn();
			backend.onError = onError;
			ws.simulateMessage(JSON.stringify({ error: { code: 429, message: 'Quota exceeded' } }));
			await flush();
			expect(onError).toHaveBeenCalledWith('api_error', 'Quota exceeded');
		});

		it('drops frames that arrive after close()', async () => {
			const { backend, ws, onInterim, onFinal } = await connected();
			ws.simulateMessage(new Blob([final('late')]));
			backend.close();
			await flush();
			expect(onInterim).not.toHaveBeenCalled();
			expect(onFinal).not.toHaveBeenCalled();
		});
	});

	describe('rotation (10-minute connection limit)', () => {
		it('opens a new connection after the soft limit when there is no speech, then flushes and drops the old one', async () => {
			const { backend, ws: first, onFinal, onClosed } = await connected();

			await vi.advanceTimersByTimeAsync(ROTATE);
			const second = mockWsManager.mockWs;
			expect(second).not.toBe(first);
			second.simulateOpen();
			expect(sent(second)[0].setup).toBeDefined();

			// Audio stays on the old connection until the new one is ready.
			await backend.sendAudio('OLD');
			expect(sent(first).at(-1)).toEqual({ realtimeInput: { audio: { data: 'OLD', mimeType: 'audio/pcm;rate=16000' } } });

			second.simulateMessage(JSON.stringify({ setupComplete: {} }));
			await flush();
			second.clearSentMessages();
			await backend.sendAudio('NEW');
			expect(sent(second)).toEqual([{ realtimeInput: { audio: { data: 'NEW', mimeType: 'audio/pcm;rate=16000' } } }]);
			expect(sent(first).at(-1)).toEqual({ realtimeInput: { audioStreamEnd: true } });

			// With no utterance in progress, it is closed after the drain time, without onClosed.
			await vi.advanceTimersByTimeAsync(5_010);
			expect(first.readyState).toBe(3);
			expect(onClosed).not.toHaveBeenCalled();
			expect(onFinal).not.toHaveBeenCalled();
			expect(backend.getStatus()).toBe('connected');
		});

		it('rotates again one period after a rotation, and not at the old hard deadline', async () => {
			const { ws: first } = await connected();
			await vi.advanceTimersByTimeAsync(ROTATE);
			const second = await confirmSetup();
			expect(second).not.toBe(first);

			await vi.advanceTimersByTimeAsync(60_000); // the hard deadline of the first connection
			expect(mockWsManager.mockWs).toBe(second);
			second.simulateMessage(activity('ACTIVITY_START'));
			second.simulateMessage(activity('ACTIVITY_END'));
			await flush();
			expect(mockWsManager.mockWs).toBe(second);

			await vi.advanceTimersByTimeAsync(ROTATE - 60_000);
			expect(mockWsManager.mockWs).not.toBe(second);
		});

		it('keeps a replaced connection open until the final of its utterance, and does not forward its interims', async () => {
			const { ws: first, onInterim, onFinal } = await connected();
			first.simulateMessage(activity('ACTIVITY_START'));
			first.simulateMessage(interim('one'));
			await vi.advanceTimersByTimeAsync(ROTATE + 60_000); // hard limit, in the middle of the utterance
			await confirmSetup();
			expect(sent(first).at(-1)).toEqual({ realtimeInput: { audioStreamEnd: true } });

			first.simulateMessage(interim('one two'));
			first.simulateMessage(activity('ACTIVITY_END'));
			await flush();
			expect(first.readyState).toBe(1);

			first.simulateMessage(final('one two three'));
			await flush();
			expect(onInterim).toHaveBeenCalledTimes(1);
			expect(onFinal).toHaveBeenCalledTimes(1);
			expect(onFinal.mock.calls[0][0].message_id).toBe(onInterim.mock.calls[0][0].message_id);
			expect(first.readyState).toBe(3);
		});

		it('keeps a replaced connection open for the final of speech that had no interim yet', async () => {
			const { ws: first, onFinal } = await connected();
			first.simulateMessage(activity('ACTIVITY_START'));
			await vi.advanceTimersByTimeAsync(ROTATE + 60_000);
			await confirmSetup();

			first.simulateMessage(activity('ACTIVITY_END'));
			await flush();
			expect(first.readyState).toBe(1);

			first.simulateMessage(final('yes'));
			await flush();
			expect(onFinal).toHaveBeenCalledTimes(1);
			expect(first.readyState).toBe(3);
		});

		it('ignores an error frame and a goAway on a replaced connection', async () => {
			const { backend, ws: first } = await connected();
			const onError = vi.fn();
			backend.onError = onError;
			await vi.advanceTimersByTimeAsync(ROTATE);
			const second = await confirmSetup();

			first.simulateMessage(JSON.stringify({ error: { code: 500, message: 'Internal' } }));
			first.simulateMessage(JSON.stringify({ goAway: { timeLeft: '1s' } }));
			await flush();
			expect(onError).not.toHaveBeenCalled();
			expect(mockWsManager.mockWs).toBe(second);
		});

		it('close() during a rotation closes both connections and stops all timers', async () => {
			const { backend, ws: first, onClosed } = await connected();
			await vi.advanceTimersByTimeAsync(ROTATE);
			const second = mockWsManager.mockWs;
			second.simulateOpen();
			backend.close();
			await vi.advanceTimersByTimeAsync(ROTATE + 70_000);
			expect(first.readyState).toBe(3);
			expect(second.readyState).toBe(3);
			expect(mockWsManager.mockWs).toBe(second); // no further connection
			expect(onClosed).not.toHaveBeenCalled();
		});

		it('reports onClosed once when the connection in use closes before its replacement is ready', async () => {
			const { backend, ws: first, onClosed } = await connected();
			await vi.advanceTimersByTimeAsync(ROTATE);
			const second = mockWsManager.mockWs;
			second.simulateOpen();
			first.simulateClose(1008, 'limit');
			await flush();
			expect(onClosed).toHaveBeenCalledTimes(1);
			expect(backend.getStatus()).toBe('failed');
			expect(second.readyState).toBe(3);
		});

		it('with GEMINI_ROTATE_AFTER_MS=0 rotates only on goAway', async () => {
			config.gemini.rotateAfterMs = 0;
			const { ws: first } = await connected();
			await vi.advanceTimersByTimeAsync(20 * 60_000);
			expect(mockWsManager.mockWs).toBe(first);
			first.simulateMessage(JSON.stringify({ goAway: { timeLeft: '10s' } }));
			await flush();
			expect(mockWsManager.mockWs).not.toBe(first);
		});

		it('waits for the end of the current utterance before it rotates', async () => {
			const { ws: first } = await connected();
			first.simulateMessage(activity('ACTIVITY_START'));
			await vi.advanceTimersByTimeAsync(ROTATE + 1_000);
			expect(mockWsManager.mockWs).toBe(first);

			first.simulateMessage(activity('ACTIVITY_END'));
			await flush();
			expect(mockWsManager.mockWs).not.toBe(first);
		});

		it('rotates in the middle of an utterance 60 s after the soft limit', async () => {
			const { ws: first } = await connected();
			first.simulateMessage(activity('ACTIVITY_START'));
			await vi.advanceTimersByTimeAsync(ROTATE + 59_000);
			expect(mockWsManager.mockWs).toBe(first);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(mockWsManager.mockWs).not.toBe(first);
		});

		it('closes the replaced connection at its last final, before the drain time', async () => {
			const { ws: first, onFinal, onClosed } = await connected();
			await vi.advanceTimersByTimeAsync(ROTATE);
			const second = mockWsManager.mockWs;
			second.simulateOpen();
			second.simulateMessage(JSON.stringify({ setupComplete: {} }));
			await flush();

			first.simulateMessage(final('last words'));
			await flush();
			expect(onFinal).toHaveBeenCalledTimes(1);
			expect(first.readyState).toBeGreaterThanOrEqual(2);
			expect(second.readyState).toBe(1);
			expect(onClosed).not.toHaveBeenCalled();
		});

		it('rotates at once on goAway', async () => {
			const { ws: first } = await connected();
			first.simulateMessage(activity('ACTIVITY_START'));
			first.simulateMessage(JSON.stringify({ goAway: { timeLeft: '10s' } }));
			await flush();
			expect(mockWsManager.mockWs).not.toBe(first);
		});

		it('keeps the old connection and retries when the new one fails', async () => {
			const { backend, ws: first, onClosed } = await connected();
			await vi.advanceTimersByTimeAsync(ROTATE);
			const second = mockWsManager.mockWs;
			second.simulateOpen();
			second.simulateClose(1011, 'busy');
			await flush();

			await backend.sendAudio('STILL');
			expect(sent(first).at(-1).realtimeInput.audio.data).toBe('STILL');
			expect(onClosed).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(5_000);
			const third = mockWsManager.mockWs;
			expect(third).not.toBe(second);

			// The retry completes the rotation.
			await confirmSetup();
			await backend.sendAudio('NEW');
			expect(sent(third)[0].realtimeInput.audio.data).toBe('NEW');
			expect(sent(first).at(-1)).toEqual({ realtimeInput: { audioStreamEnd: true } });
		});

		it('retries a rotation whose replacement does not confirm its setup within 10 s', async () => {
			const { ws: first, onClosed } = await connected();
			await vi.advanceTimersByTimeAsync(ROTATE);
			const second = mockWsManager.mockWs;
			second.simulateOpen();
			await vi.advanceTimersByTimeAsync(10_001);
			expect(second.readyState).toBe(3);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(mockWsManager.mockWs).not.toBe(second);
			expect(mockWsManager.mockWs).not.toBe(first);
			expect(onClosed).not.toHaveBeenCalled();
		});

		it('after an urgent rotation completes, a later retry waits for a pause again', async () => {
			const { ws: first } = await connected();
			first.simulateMessage(JSON.stringify({ goAway: { timeLeft: '10s' } }));
			await flush();
			mockWsManager.mockWs.simulateClose(1011, 'busy');
			await vi.advanceTimersByTimeAsync(5_000);
			const third = await confirmSetup();

			third.simulateMessage(activity('ACTIVITY_START'));
			await vi.advanceTimersByTimeAsync(ROTATE);
			expect(mockWsManager.mockWs).toBe(third); // speech: no rotation at the soft limit
			third.simulateMessage(activity('ACTIVITY_END'));
			await flush();
			const fourth = mockWsManager.mockWs;
			expect(fourth).not.toBe(third);
			fourth.simulateClose(1011, 'busy');
			third.simulateMessage(activity('ACTIVITY_START'));
			await vi.advanceTimersByTimeAsync(5_000);
			expect(mockWsManager.mockWs).toBe(fourth); // no retry during speech
		});

		it('waits for a pause in speech before it retries, until the hard deadline', async () => {
			const { ws: first } = await connected();
			await vi.advanceTimersByTimeAsync(ROTATE);
			const second = mockWsManager.mockWs;
			second.simulateClose(1011, 'busy');
			first.simulateMessage(activity('ACTIVITY_START'));
			await vi.advanceTimersByTimeAsync(5_000);
			expect(mockWsManager.mockWs).toBe(second); // no retry during speech

			first.simulateMessage(activity('ACTIVITY_END'));
			await flush();
			expect(mockWsManager.mockWs).not.toBe(second);
		});

		it('retries an urgent rotation whose replacement fails with an error and then a close', async () => {
			config.gemini.rotateAfterMs = 0;
			const { ws: first, onClosed } = await connected();
			first.simulateMessage(goAway());
			await flush();
			const second = mockWsManager.mockWs;
			expect(second).not.toBe(first);
			second.simulateError('');
			second.simulateClose(1006, '', false);
			await flush();
			expect(errorTypes()).toEqual(['websocket_error', 'rotation_failed']);

			first.simulateMessage(activity('ACTIVITY_START'));
			await vi.advanceTimersByTimeAsync(5_000);
			const third = mockWsManager.mockWs;
			expect(third).not.toBe(second); // urgent: the retry does not wait for a pause
			await confirmSetup();
			expect(rotations()).toBe(1);
			expect(onClosed).not.toHaveBeenCalled();
		});

		it('does not try again at each pause while a retry waits for its delay', async () => {
			const { ws: first } = await connected();
			await vi.advanceTimersByTimeAsync(ROTATE);
			const second = mockWsManager.mockWs;
			second.simulateClose(1011, 'busy');
			await flush();
			for (let i = 0; i < 3; i++) {
				first.simulateMessage(activity('ACTIVITY_START'));
				first.simulateMessage(activity('ACTIVITY_END'));
				await vi.advanceTimersByTimeAsync(1_000);
			}
			expect(mockWsManager.mockWs).toBe(second);
			await vi.advanceTimersByTimeAsync(2_000);
			expect(mockWsManager.mockWs).not.toBe(second);
		});

		it('keeps a replaced connection open for the finals of two utterances', async () => {
			const { ws: first, onFinal } = await connected();
			first.simulateMessage(activity('ACTIVITY_START'));
			first.simulateMessage(interim('one'));
			await vi.advanceTimersByTimeAsync(ROTATE);
			first.simulateMessage(activity('ACTIVITY_END')); // the rotation starts; the final of "one" is not in yet
			await flush();
			const second = mockWsManager.mockWs;
			expect(second).not.toBe(first);
			first.simulateMessage(activity('ACTIVITY_START')); // speech again during the setup of the replacement
			await confirmSetup();

			first.simulateMessage(final('one'));
			await flush();
			expect(first.readyState).toBe(1);
			first.simulateMessage(activity('ACTIVITY_END'));
			first.simulateMessage(final('two'));
			await flush();
			expect(onFinal.mock.calls.map((c) => c[0].transcript[0].text)).toEqual(['one', 'two']);
			expect(first.readyState).toBe(3);
		});

		it('sends the last interim of a replaced connection as the final at the drain timeout', async () => {
			const { ws: first, onInterim, onFinal } = await connected();
			first.simulateMessage(activity('ACTIVITY_START'));
			first.simulateMessage(interim('never finished'));
			await vi.advanceTimersByTimeAsync(ROTATE + 60_000);
			await confirmSetup();
			await vi.advanceTimersByTimeAsync(4_999);
			expect(first.readyState).toBe(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(first.readyState).toBeGreaterThanOrEqual(2);
			expect(onFinal).toHaveBeenCalledTimes(1);
			expect(onFinal.mock.calls[0][0].transcript[0].text).toBe('never finished');
			expect(onFinal.mock.calls[0][0].message_id).toBe(onInterim.mock.calls[0][0].message_id);
			expect(errorTypes()).toContain('final_missing');
		});

		it('sends the last interim as the final when the server closes a replaced connection first', async () => {
			const { ws: first, onFinal, onClosed } = await connected();
			first.simulateMessage(activity('ACTIVITY_START'));
			first.simulateMessage(interim('cut off'));
			await vi.advanceTimersByTimeAsync(ROTATE + 60_000);
			await confirmSetup();
			first.simulateClose(1000, '');
			expect(onFinal.mock.calls.map((c) => c[0].transcript[0].text)).toEqual(['cut off']);
			expect(onClosed).not.toHaveBeenCalled();
		});

		it('counts each rotation', async () => {
			await connected();
			await vi.advanceTimersByTimeAsync(ROTATE);
			await confirmSetup();
			await vi.advanceTimersByTimeAsync(ROTATE);
			await confirmSetup();
			expect(rotations()).toBe(2);
		});
	});
});
