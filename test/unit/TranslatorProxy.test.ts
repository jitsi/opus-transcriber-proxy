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
 * Tests for TranslatorProxy (sources model, PR jitsi/jitsi-videobridge#2419).
 *
 * Covers:
 * - ping/pong
 * - `sources` opens one connection per (input source, language) request
 * - `sources` reconciliation: re-sending with fewer requests closes removed sessions
 * - request parsing splits the language off the LAST "."
 * - media keyed by the input (export) source name fans to every language for that source
 * - returned audio is tagged with the request name verbatim
 * - dev/replay path: start-translation + media lazily creates a connection tagged {src}.{lang}
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TranslatorProxy } from '../../src/translatorproxy';
import { markVoiceRefused, resetRefusedVoices, voiceForSource } from '../../src/translate/voices';
import { TranslatorConnection } from '../../src/TranslatorConnection';

vi.mock('../../src/logger', () => ({
	default: {
		info: vi.fn(),
		error: vi.fn(),
		warn: vi.fn(),
		debug: vi.fn(),
	},
}));

// Mock TranslatorConnection so no real OpenAI websocket / WASM codec is created. The mock
// records its (input source name, target language) and exposes handleMediaEvent/close spies.
vi.mock('../../src/TranslatorConnection', () => ({
	TranslatorConnection: vi.fn(function (this: any, inputSourceName: string, options: { targetLanguage: string }) {
		this.inputSourceName = inputSourceName;
		this.targetLanguage = options.targetLanguage;
		this.handleMediaEvent = vi.fn();
		this.resetChunkTracking = vi.fn();
		this.close = vi.fn();
		this.onClosed = undefined;
		this.onError = undefined;
		this.onTranscription = undefined;
		this.onAudioFrame = undefined;
		this.onTalkStart = undefined;
		this.onTalkStop = undefined;
	}),
	normalizeTargetLanguage: vi.fn((lang: string) => {
		const norm = String(lang).toLowerCase();
		const supported = ['en', 'es', 'de', 'fr', 'ja', 'pt'];
		if (!supported.includes(norm)) {
			throw new Error(`Unsupported language: ${lang}`);
		}
		return norm;
	}),
}));

const MockedConnection = vi.mocked(TranslatorConnection);

// Minimal runtime stub. TranslatorConnection is mocked, so the proxy only touches logger and
// buildServerInfo (returning undefined skips the server-info send). Cast to satisfy the type.
const mockRuntime: any = {
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
	config: { openaiApiKey: 'test-key' },
	buildServerInfo: () => undefined,
};

function mediaMessage(tag: string) {
	return JSON.stringify({
		event: 'media',
		// As the bridge sends them: decimal strings.
		media: { tag, chunk: '1', timestamp: '1000', payload: 'AAAA' },
	});
}

function sourcesMessage(exports: string[], requests: string[]) {
	return JSON.stringify({ event: 'sources', exports, requests });
}

/** Constructor args for every created connection: [inputSourceName, targetLanguage]. */
function createdPairs(): Array<[string, string]> {
	return MockedConnection.mock.calls.map((c) => [c[0] as string, (c[1] as any).targetLanguage]);
}

describe('TranslatorProxy (sources model)', () => {
	let mockWebSocket: any;

	beforeEach(() => {
		vi.clearAllMocks();
		const eventListeners = new Map<string, Function[]>();
		mockWebSocket = {
			OPEN: 1,
			readyState: 1,
			addEventListener: vi.fn((event: string, listener: Function) => {
				if (!eventListeners.has(event)) {
					eventListeners.set(event, []);
				}
				eventListeners.get(event)!.push(listener);
			}),
			send: vi.fn(),
			close: vi.fn(),
			emit: (event: string, data?: any) => {
				(eventListeners.get(event) || []).forEach((listener) => listener(data));
			},
		};
	});

	describe('bridge socket close', () => {
		it('logs a clean close at info with its code and tears down once', () => {
			const proxy = new TranslatorProxy(mockWebSocket, {}, mockRuntime);
			const closed = vi.fn();
			proxy.on('closed', closed);
			mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });
			expect(MockedConnection.mock.instances).toHaveLength(1);

			mockWebSocket.emit('close', { code: 1001, reason: 'closing', wasClean: true });

			expect(mockRuntime.logger.info).toHaveBeenCalledWith(
				'TranslatorProxy bridge WebSocket closed: code=1001 reason="closing" wasClean=true',
			);
			expect(mockRuntime.logger.error).not.toHaveBeenCalled();
			// Nothing a direction still holds in its pacer can reach anyone.
			expect(MockedConnection.mock.instances[0].close).toHaveBeenCalledWith(false);
			expect(closed).toHaveBeenCalledTimes(1);

			mockWebSocket.emit('close', { code: 1001, reason: 'closing', wasClean: true });
			expect(closed).toHaveBeenCalledTimes(1);
			const closeLines = mockRuntime.logger.info.mock.calls.filter((c: unknown[]) => String(c[0]).includes('bridge WebSocket closed'));
			expect(closeLines).toHaveLength(1);
		});

		it('reports an error followed by the close in the close line, not at error level (the Worker sequence)', () => {
			const proxy = new TranslatorProxy(mockWebSocket, {}, mockRuntime);
			const closed = vi.fn();
			proxy.on('closed', closed);

			mockWebSocket.emit('error', { message: 'Uncaught Error: Network connection lost.' });
			expect(closed).not.toHaveBeenCalled();
			expect(mockRuntime.logger.error).not.toHaveBeenCalled();

			mockWebSocket.emit('close', { code: 1006, reason: 'WebSocket disconnected without sending Close frame.', wasClean: false });

			expect(closed).toHaveBeenCalledTimes(1);
			expect(mockRuntime.logger.error).not.toHaveBeenCalled();
			expect(mockRuntime.logger.info).toHaveBeenCalledWith(
				'TranslatorProxy bridge WebSocket closed: code=1006 reason="WebSocket disconnected without sending Close frame." wasClean=false after error: Uncaught Error: Network connection lost.',
			);
		});

		it('logs an error arriving after the close at debug and does nothing else (the other Worker order)', () => {
			const proxy = new TranslatorProxy(mockWebSocket, {}, mockRuntime);
			const closed = vi.fn();
			proxy.on('closed', closed);

			mockWebSocket.emit('close', { code: 1001, reason: 'closing', wasClean: true });
			mockWebSocket.emit('error', { message: 'Uncaught Error: Network connection lost.' });

			expect(closed).toHaveBeenCalledTimes(1);
			expect(mockRuntime.logger.error).not.toHaveBeenCalled();
			expect(mockRuntime.logger.info).toHaveBeenCalledWith(
				'TranslatorProxy bridge WebSocket closed: code=1001 reason="closing" wasClean=true',
			);
			expect(mockRuntime.logger.debug).toHaveBeenCalledWith(
				'TranslatorProxy bridge WebSocket error: Uncaught Error: Network connection lost.',
			);
		});

		it('keeps any other bridge error at error level (a Node connection reset)', () => {
			const proxy = new TranslatorProxy(mockWebSocket, {}, mockRuntime);
			const closed = vi.fn();
			proxy.on('closed', closed);

			mockWebSocket.emit('error', { message: 'read ECONNRESET' });
			expect(mockRuntime.logger.error).toHaveBeenCalledWith('TranslatorProxy bridge WebSocket error: read ECONNRESET');

			mockWebSocket.emit('close', { code: 1006, reason: '', wasClean: false });
			expect(closed).toHaveBeenCalledTimes(1);
			expect(mockRuntime.logger.info).toHaveBeenCalledWith(
				'TranslatorProxy bridge WebSocket closed: code=1006 reason="" wasClean=false after error: read ECONNRESET',
			);
		});

		it('reports the close that the proxy asked for as its own, and still emits closed', () => {
			const proxy = new TranslatorProxy(mockWebSocket, {}, mockRuntime);
			const closed = vi.fn();
			proxy.on('closed', closed);
			mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });

			proxy.close();
			expect(mockWebSocket.close).toHaveBeenCalled();
			// The socket's close event follows, as the runtime delivers it.
			mockWebSocket.emit('close', { code: 1005, reason: '', wasClean: true });

			expect(closed).toHaveBeenCalledTimes(1);
			expect(mockRuntime.logger.info).toHaveBeenCalledWith(
				'TranslatorProxy closed the bridge WebSocket: code=1005 reason="" wasClean=true',
			);
		});

		it('quotes a reason the peer chose, so it cannot split the log line', () => {
			const proxy = new TranslatorProxy(mockWebSocket, {}, mockRuntime);
			mockWebSocket.emit('close', { code: 1000, reason: 'x\nERROR fake line', wasClean: true });
			expect(mockRuntime.logger.info).toHaveBeenCalledWith(
				'TranslatorProxy bridge WebSocket closed: code=1000 reason="x\\nERROR fake line" wasClean=true',
			);
		});

		it('reports a close event with no detail without throwing', () => {
			const proxy = new TranslatorProxy(mockWebSocket, {}, mockRuntime);
			const closed = vi.fn();
			proxy.on('closed', closed);
			mockWebSocket.emit('close', undefined);
			expect(closed).toHaveBeenCalledTimes(1);
			expect(mockRuntime.logger.info).toHaveBeenCalledWith(
				'TranslatorProxy bridge WebSocket closed: code=none reason="" wasClean=unknown',
			);
		});
	});

	it('responds to ping with pong (preserving id)', () => {
		new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', { data: JSON.stringify({ event: 'ping', id: 7 }) });
		expect(mockWebSocket.send).toHaveBeenCalledWith(JSON.stringify({ event: 'pong', id: 7 }));
	});

	it('opens one connection per request, keyed by input source name + language', () => {
		new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', {
			data: sourcesMessage(['523834112-a0'], ['523834112-a0.en', '523834112-a0.de']),
		});

		expect(MockedConnection).toHaveBeenCalledTimes(2);
		expect(createdPairs().sort()).toEqual([
			['523834112-a0', 'de'],
			['523834112-a0', 'en'],
		]);
	});

	it('parses the language from the LAST dot, preserving the input source name', () => {
		new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', { data: sourcesMessage([], ['523834112-a0.en']) });

		expect(MockedConnection).toHaveBeenCalledWith('523834112-a0', { targetLanguage: 'en', provider: 'openai' }, mockRuntime);
	});

	it('fans media (keyed by input source name) to every language for that source', () => {
		new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', {
			data: sourcesMessage(['523834112-a0'], ['523834112-a0.en', '523834112-a0.de']),
		});
		mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });

		MockedConnection.mock.instances.forEach((inst) => {
			expect((inst as any).handleMediaEvent).toHaveBeenCalledTimes(1);
		});
	});

	it('resets the chunk tracking of every direction of a source on its start event', () => {
		new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', {
			data: sourcesMessage(['523834112-a0', 'other-a0'], ['523834112-a0.en', '523834112-a0.de', 'other-a0.en']),
		});
		// The bridge numbers the chunks of a stream from its start event.
		mockWebSocket.emit('message', {
			data: JSON.stringify({ event: 'start', start: { tag: '523834112-a0', mediaFormat: { encoding: 'opus', sampleRate: 48000, channels: 2 } } }),
		});

		const resets = MockedConnection.mock.instances.map((inst: any) => [inst.inputSourceName, inst.targetLanguage, inst.resetChunkTracking.mock.calls.length]);
		expect(resets.sort()).toEqual([
			['523834112-a0', 'de', 1],
			['523834112-a0', 'en', 1],
			['other-a0', 'en', 0],
		]);
	});

	it('ignores a start event with no tag, or for a source with no direction', () => {
		new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });
		mockWebSocket.emit('message', { data: JSON.stringify({ event: 'start' }) });
		mockWebSocket.emit('message', { data: JSON.stringify({ event: 'start', start: { tag: 7 } }) });
		mockWebSocket.emit('message', { data: JSON.stringify({ event: 'start', start: { tag: 'other-a0' } }) });

		expect((MockedConnection.mock.instances[0] as any).resetChunkTracking).not.toHaveBeenCalled();
	});

	it('ignores media for a source with no requested translations', () => {
		new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });
		mockWebSocket.emit('message', { data: mediaMessage('other-a0') });

		// Only the one requested connection exists, and it didn't receive the unrelated media.
		expect(MockedConnection).toHaveBeenCalledTimes(1);
		expect((MockedConnection.mock.instances[0] as any).handleMediaEvent).not.toHaveBeenCalled();
	});

	it('reconciles: re-sending sources with fewer requests closes removed sessions', () => {
		new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', {
			data: sourcesMessage(['523834112-a0'], ['523834112-a0.en', '523834112-a0.de']),
		});
		const [enConn, deConn] = MockedConnection.mock.instances;

		// Drop the German request.
		mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });

		const closedSet = new Set(
			MockedConnection.mock.instances.filter((i) => (i as any).close.mock.calls.length > 0).map((i) => (i as any).targetLanguage),
		);
		expect(closedSet).toEqual(new Set(['de']));
		// No new connections were created for the still-requested English session.
		expect(MockedConnection).toHaveBeenCalledTimes(2);
		void enConn;
		void deConn;
	});

	it('skips the close-time burst where nobody can hear it, and keeps it on a graceful shutdown', () => {
		const proxy = new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en', '523834112-a0.de']) });
		// A direction dropped from requests: nobody listens to it any more.
		mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });
		const de = MockedConnection.mock.instances.find((i: any) => i.targetLanguage === 'de') as any;
		expect(de.close).toHaveBeenCalledWith(false);
		// The bridge socket closing: the burst would go nowhere.
		mockWebSocket.emit('close', {});
		const en = MockedConnection.mock.instances.find((i: any) => i.targetLanguage === 'en') as any;
		expect(en.close).toHaveBeenCalledWith(false);
		void proxy;
	});

	it('a graceful shutdown of the proxy releases the queued tail to the still-open bridge socket', () => {
		const proxy = new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });
		proxy.close();
		const only = MockedConnection.mock.instances[0] as any;
		expect(only.close).toHaveBeenCalledTimes(1);
		expect(only.close).not.toHaveBeenCalledWith(false);
	});

	it('reconciles: an empty requests list closes everything', () => {
		new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });
		const conn = MockedConnection.mock.instances[0] as any;

		mockWebSocket.emit('message', { data: sourcesMessage([], []) });
		expect(conn.close).toHaveBeenCalledTimes(1);
	});

	it('tags returned audio with the request name verbatim', () => {
		const proxy = new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });
		const conn = MockedConnection.mock.instances[0] as any;

		const frames: any[] = [];
		proxy.on('audioFrame', (data) => frames.push(data));
		// The connection supplies tag/chunk/timestamp/payload; the proxy assigns the wire-envelope
		// sequence number itself (per-proxy, starting at 0), so any value the connection passes is ignored.
		conn.onAudioFrame('ignored-input-tag', 5, 960, 'OPUSB64', 23, true);

		expect(frames).toHaveLength(1);
		expect(frames[0]).toMatchObject({
			tag: '523834112-a0.en',
			language: 'en',
			chunk: 5,
			timestamp: 960,
			payload: 'OPUSB64',
			audioLevel: 23,
			vad: true,
			sequenceNumber: 0,
		});
	});

	it('draws talk start/stop from the same wire-envelope counter as audio, so start < frames < stop', () => {
		const proxy = new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });
		const conn = MockedConnection.mock.instances[0] as any;

		// Record every outbound envelope's sequenceNumber in the order the proxy emits it.
		const events: Array<{ kind: string; sequenceNumber: number }> = [];
		proxy.on('talkStart', (d: any) => events.push({ kind: 'start', sequenceNumber: d.sequenceNumber }));
		proxy.on('audioFrame', (d: any) => events.push({ kind: 'frame', sequenceNumber: d.sequenceNumber }));
		proxy.on('talkStop', (d: any) => events.push({ kind: 'stop', sequenceNumber: d.sequenceNumber }));

		// Fire the connection callbacks in the production order: talk-start before the first frame (see
		// TranslatorConnection.sendAudioFrame), then the frames, then talk-stop at end-of-utterance.
		conn.onTalkStart('523834112-a0.en', 0);
		conn.onAudioFrame('523834112-a0.en', 1, 0, 'P');
		conn.onAudioFrame('523834112-a0.en', 2, 960, 'P');
		conn.onTalkStop('523834112-a0.en', 1920, { bytesSent: 6, duration: 40 });

		expect(events.map((e) => e.kind)).toEqual(['start', 'frame', 'frame', 'stop']);
		const seqs = events.map((e) => e.sequenceNumber);
		// One shared per-proxy counter advanced in callback-firing order -> strictly increasing, so on the single
		// outbound WebSocket the bridge always sees talkStart before the frames it brackets and talkStop after them.
		expect(seqs).toEqual([0, 1, 2, 3]);
		expect(seqs[0]).toBeLessThan(seqs[1]); // start before first frame
		expect(seqs[3]).toBeGreaterThan(seqs[2]); // stop after last frame
	});

	it('attributes transcription to the input source name', () => {
		const proxy = new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });
		const conn = MockedConnection.mock.instances[0] as any;

		const transcripts: any[] = [];
		proxy.on('transcription', (data) => transcripts.push(data));
		conn.onTranscription('hola', 'en');

		expect(transcripts[0]).toMatchObject({ transcript: 'hola', targetLanguage: 'en', tag: '523834112-a0' });
	});

	it('reports transcripts in the language as requested, not as the provider code', () => {
		const proxy = new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.ES']) });
		expect(MockedConnection).toHaveBeenCalledWith('523834112-a0', { targetLanguage: 'es', provider: 'openai' }, mockRuntime);
		const conn = MockedConnection.mock.instances[0] as any;

		const transcripts: any[] = [];
		proxy.on('transcription', (data) => transcripts.push(data));
		conn.onTranscription('hola', 'es', false);

		expect(transcripts[0]).toMatchObject({ transcript: 'hola', targetLanguage: 'ES', tag: '523834112-a0' });
	});

	it('warns when two requests for one source map to the same provider language, and serves the last', () => {
		const runtime: any = { ...mockRuntime, logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } };
		new TranslatorProxy(mockWebSocket, {}, runtime);
		mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.es', '523834112-a0.ES']) });
		expect(createdPairs()).toEqual([['523834112-a0', 'es']]);
		expect(runtime.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/"523834112-a0\.es" and "523834112-a0\.ES" .* same language \(es\).*only "523834112-a0\.ES"/));
	});

	it('dev path: start-translation + media lazily creates a connection tagged {src}.{lang}', () => {
		const proxy = new TranslatorProxy(mockWebSocket, {}, mockRuntime);
		mockWebSocket.emit('message', { data: JSON.stringify({ event: 'start-translation', translation: { language: 'en' } }) });
		mockWebSocket.emit('message', { data: mediaMessage('spk-1') });

		expect(MockedConnection).toHaveBeenCalledWith('spk-1', { targetLanguage: 'en', provider: 'openai' }, mockRuntime);

		const conn = MockedConnection.mock.instances[0] as any;
		const frames: any[] = [];
		proxy.on('audioFrame', (data) => frames.push(data));
		conn.onAudioFrame('spk-1', 1, 0, 'P', 1);
		expect(frames[0]).toMatchObject({ tag: 'spk-1.en', language: 'en' });
	});

	it('dev path: languages seeded from initialLanguages translate every source', () => {
		new TranslatorProxy(mockWebSocket, { initialLanguages: ['en'] }, mockRuntime);
		mockWebSocket.emit('message', { data: mediaMessage('spk-1') });

		expect(MockedConnection).toHaveBeenCalledTimes(1);
		expect(MockedConnection).toHaveBeenCalledWith('spk-1', { targetLanguage: 'en', provider: 'openai' }, mockRuntime);
	});

	it('wires an onUsageReport callback onto the connection when a translationToken is set', () => {
		new TranslatorProxy(mockWebSocket, { translationToken: 'tt_secret' }, mockRuntime);
		mockWebSocket.emit('message', { data: sourcesMessage([], ['523834112-a0.en']) });

		expect(MockedConnection).toHaveBeenCalledWith(
			'523834112-a0',
			expect.objectContaining({ targetLanguage: 'en', onUsageReport: expect.any(Function) }),
			mockRuntime,
		);
	});

	it('passes the connection provider to every direction and reports it in the server info', () => {
		const infoRuntime: any = { ...mockRuntime, buildServerInfo: vi.fn(() => ({ event: 'info' })) };
		new TranslatorProxy(mockWebSocket, { provider: 'xai' }, infoRuntime);
		expect(infoRuntime.buildServerInfo).toHaveBeenCalledWith('xai');
		mockWebSocket.emit('message', { data: sourcesMessage([], ['523834112-a0.en']) });
		expect(MockedConnection).toHaveBeenCalledWith('523834112-a0', expect.objectContaining({ provider: 'xai' }), infoRuntime);
	});

	it('defaults the provider from the runtime config', () => {
		new TranslatorProxy(mockWebSocket, {}, { ...mockRuntime, config: { provider: 'xai', xaiApiKey: 'k' } });
		mockWebSocket.emit('message', { data: sourcesMessage([], ['523834112-a0.en']) });
		expect(MockedConnection).toHaveBeenCalledWith('523834112-a0', expect.objectContaining({ provider: 'xai' }), expect.anything());
	});

	describe('per-source voices (xaiVoices)', () => {
		const voices = ['ara', 'rex'];
		const voiceRuntime: any = { ...mockRuntime, config: { provider: 'xai', xaiApiKey: 'k', xaiVoices: voices } };
		const voiceOf = (call: number) => MockedConnection.mock.calls[call][1].voice;
		// Two sources that hash to different voices, so the test tells them apart.
		const [a, b] = (() => {
			const byVoice = new Map<string, string>();
			for (let i = 0; byVoice.size < 2; i++) {
				const source = `${i.toString(16).padStart(8, '0')}-a0`;
				byVoice.set(voiceForSource(voices, source), source);
			}
			return [...byVoice.values()];
		})();

		it('gives every direction of a source the voice its id hashes to', () => {
			new TranslatorProxy(mockWebSocket, {}, voiceRuntime);
			mockWebSocket.emit('message', { data: sourcesMessage([a, b], [`${a}.en`, `${a}.de`, `${b}.en`]) });
			expect(MockedConnection).toHaveBeenCalledTimes(3);
			const byPair = new Map(MockedConnection.mock.calls.map((c: any) => [`${c[0]}.${c[1].targetLanguage}`, c[1].voice]));
			expect(byPair.get(`${a}.en`)).toBe(voiceForSource(voices, a));
			expect(byPair.get(`${a}.de`)).toBe(voiceForSource(voices, a));
			expect(byPair.get(`${b}.en`)).toBe(voiceForSource(voices, b));
			expect(byPair.get(`${a}.en`)).not.toBe(byPair.get(`${b}.en`));
		});

		it('keeps a source on its voice when its directions close, reopen or change language', () => {
			const va = voiceForSource(voices, a);
			const vb = voiceForSource(voices, b);
			new TranslatorProxy(mockWebSocket, {}, voiceRuntime);
			mockWebSocket.emit('message', { data: sourcesMessage([a, b], [`${a}.en`, `${b}.en`]) });
			expect(voiceOf(0)).toBe(va);
			expect(voiceOf(1)).toBe(vb);

			// The listener switches language: a's direction is replaced.
			mockWebSocket.emit('message', { data: sourcesMessage([a, b], [`${a}.fr`, `${b}.en`]) });
			expect(MockedConnection).toHaveBeenCalledTimes(3);
			expect(voiceOf(2)).toBe(va);

			// Translation off for everyone, then back on, b first this time.
			mockWebSocket.emit('message', { data: sourcesMessage([a, b], []) });
			mockWebSocket.emit('message', { data: sourcesMessage([a, b], [`${b}.de`]) });
			expect(voiceOf(3)).toBe(vb);
			mockWebSocket.emit('message', { data: sourcesMessage([a, b], [`${b}.de`, `${a}.de`]) });
			expect(voiceOf(4)).toBe(va);

			// A provider-side close reopens on media with the same voice.
			MockedConnection.mock.instances[4].onClosed(a, 'remote');
			mockWebSocket.emit('message', { data: mediaMessage(a) });
			expect(voiceOf(5)).toBe(va);
		});

		it('logs a source\'s voice once, and again when a refused voice moves it', () => {
			resetRefusedVoices();
			try {
				const runtime: any = { ...voiceRuntime, logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } };
				new TranslatorProxy(mockWebSocket, {}, runtime);
				mockWebSocket.emit('message', { data: sourcesMessage([a], [`${a}.en`]) });
				mockWebSocket.emit('message', { data: sourcesMessage([a], [`${a}.en`, `${a}.de`]) });
				const voiceLogs = () => runtime.logger.info.mock.calls.map((c: any[]) => String(c[0])).filter((m: string) => m.includes('speaks in voice'));
				expect(voiceLogs()).toEqual([`translation source ${a} speaks in voice ${voiceForSource(voices, a)}`]);

				const was = voiceForSource(voices, a)!;
				markVoiceRefused(was);
				const now = voiceForSource(voices, a)!;
				expect(now).not.toBe(was);
				mockWebSocket.emit('message', { data: sourcesMessage([a], [`${a}.en`, `${a}.de`, `${a}.fr`]) });
				expect(voiceLogs()).toHaveLength(2);
				expect(voiceLogs()[1]).toBe(`translation source ${a} now speaks in voice ${now} (was ${was})`);
				expect(MockedConnection.mock.calls.at(-1)![1].voice).toBe(now);
			} finally {
				resetRefusedVoices();
			}
		});

		it('after an error close for a refused voice, the reopen on media takes the next voice', () => {
			vi.useFakeTimers();
			resetRefusedVoices();
			try {
				new TranslatorProxy(mockWebSocket, {}, voiceRuntime);
				mockWebSocket.emit('message', { data: sourcesMessage([a], [`${a}.en`]) });
				const was = voiceOf(0);
				MockedConnection.mock.instances[0].onClosed(a, 'error');
				markVoiceRefused(was);
				vi.advanceTimersByTime(1500);
				mockWebSocket.emit('message', { data: mediaMessage(a) });
				expect(MockedConnection).toHaveBeenCalledTimes(2);
				expect(voiceOf(1)).not.toBe(was);
				expect(voiceOf(1)).toBe(voiceForSource(voices, a));
			} finally {
				resetRefusedVoices();
				vi.useRealTimers();
			}
		});

		it('with every voice refused, passes no voice and says so once at warn', () => {
			resetRefusedVoices();
			try {
				const runtime: any = { ...voiceRuntime, logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } };
				for (const v of voices) markVoiceRefused(v);
				new TranslatorProxy(mockWebSocket, {}, runtime);
				mockWebSocket.emit('message', { data: sourcesMessage([a], [`${a}.en`, `${a}.de`]) });
				expect(MockedConnection).toHaveBeenCalledTimes(2);
				expect(MockedConnection.mock.calls[0][1]).not.toHaveProperty('voice');
				expect(MockedConnection.mock.calls[1][1]).not.toHaveProperty('voice');
				const warns = runtime.logger.warn.mock.calls.map((c: any[]) => String(c[0])).filter((m: string) => m.includes('every voice of XAI_TRANSLATION_VOICES'));
				expect(warns).toHaveLength(1);
			} finally {
				resetRefusedVoices();
			}
		});

		it('sends no voice when the list is unset, or the provider is not xAI', () => {
			new TranslatorProxy(mockWebSocket, {}, { ...mockRuntime, config: { provider: 'xai', xaiApiKey: 'k' } });
			mockWebSocket.emit('message', { data: sourcesMessage([a], [`${a}.en`]) });
			expect(MockedConnection.mock.calls[0][1]).not.toHaveProperty('voice');

			new TranslatorProxy(mockWebSocket, { provider: 'openai' }, voiceRuntime);
			mockWebSocket.emit('message', { data: sourcesMessage([a], [`${a}.en`]) });
			expect(MockedConnection.mock.calls[1][1]).not.toHaveProperty('voice');
		});
	});

	describe('reopening a requested direction whose connection went away', () => {
		beforeEach(() => vi.useFakeTimers());
		afterEach(() => vi.useRealTimers());

		function requestOne(): any {
			new TranslatorProxy(mockWebSocket, {}, mockRuntime);
			mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });
			expect(MockedConnection).toHaveBeenCalledTimes(1);
			return MockedConnection.mock.instances[0];
		}

		it('reopens on the next media frame after an idle or provider-side close, with no delay', () => {
			const first = requestOne();
			first.onClosed('523834112-a0', 'idle');
			expect(MockedConnection).toHaveBeenCalledTimes(1); // nothing until media arrives

			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(2);
			expect(createdPairs()[1]).toEqual(['523834112-a0', 'en']);
			// The frame that triggered the reopen is delivered to the new connection.
			expect(MockedConnection.mock.instances[1].handleMediaEvent).toHaveBeenCalledTimes(1);

			const second = MockedConnection.mock.instances[1];
			second.onClosed('523834112-a0', 'remote');
			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(3);
		});

		it('paces the reopen after a failure: 1 s, then doubling, cleared by a benign close', () => {
			const first = requestOne();
			first.onClosed('523834112-a0', 'error');
			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(1); // inside the 1 s backoff: dropped

			vi.advanceTimersByTime(1000);
			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(2);

			// A second failure doubles the wait.
			MockedConnection.mock.instances[1].onClosed('523834112-a0', 'error');
			vi.advanceTimersByTime(1500);
			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(2);
			vi.advanceTimersByTime(500);
			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(3);

			// A benign close clears the backoff: the next reopen is immediate.
			MockedConnection.mock.instances[2].onClosed('523834112-a0', 'idle');
			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(4);
		});

		it('does not reopen a direction the bridge has since dropped from requests', () => {
			const first = requestOne();
			mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], []) });
			expect(first.close).toHaveBeenCalled();
			first.onClosed('523834112-a0', 'local');
			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(1);
		});

		it('a stale onClosed from a connection already replaced by a reconcile does not unregister the replacement', () => {
			const first = requestOne();
			// Reconcile to a different set then back: the first connection is closed and a new one opened.
			mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], []) });
			mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });
			expect(MockedConnection).toHaveBeenCalledTimes(2);
			first.onClosed('523834112-a0', 'remote'); // late close from the old socket
			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(2); // the replacement is still registered: no third connection
			expect(MockedConnection.mock.instances[1].handleMediaEvent).toHaveBeenCalledTimes(1);
		});

		it('a stale onClosed does not clear or arm the backoff of the current connection', () => {
			const first = requestOne();
			mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], []) });
			mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });
			const second = MockedConnection.mock.instances[1];
			second.onClosed('523834112-a0', 'error'); // the live connection fails: 1 s backoff
			first.onClosed('523834112-a0', 'remote'); // late benign close of the old socket must not clear it
			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(2);
			vi.advanceTimersByTime(1000);
			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(3);
		});

		it('paces a reopen after the provider closed the session before any audio ("rejected")', () => {
			const first = requestOne();
			first.onClosed('523834112-a0', 'rejected');
			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(1000);
			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(2);
		});

		it('a sources event does not reopen a direction the idle close ended; the next media frame does', () => {
			// On a wall-clock-billed provider, reopening on every join/leave would start a paid session for
			// each muted participant each time, only to be idle-closed again.
			const first = requestOne();
			first.onClosed('523834112-a0', 'idle');
			mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0', 'other-a0'], ['523834112-a0.en', 'other-a0.en']) });
			expect(MockedConnection).toHaveBeenCalledTimes(2); // only the new direction opened
			expect(createdPairs()[1]).toEqual(['other-a0', 'en']);

			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(3);
			expect(createdPairs()[2]).toEqual(['523834112-a0', 'en']);
			// Reopened, so a later sources event treats it as an ordinary live direction again.
			MockedConnection.mock.instances[2].onClosed('523834112-a0', 'remote');
			mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0', 'other-a0'], ['523834112-a0.en', 'other-a0.en']) });
			expect(MockedConnection).toHaveBeenCalledTimes(4);
		});

		it('a sources event does not re-dial a direction inside its reopen backoff', () => {
			const first = requestOne();
			first.onClosed('523834112-a0', 'error');
			mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });
			expect(MockedConnection).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(1000);
			mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });
			expect(MockedConnection).toHaveBeenCalledTimes(2);
		});

		it('a session that carried 2 s of audio clears its backoff, so a later isolated failure starts from 1 s', () => {
			const first = requestOne();
			first.onClosed('523834112-a0', 'error'); // 1 s
			vi.advanceTimersByTime(1000);
			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(2);
			const second = MockedConnection.mock.instances[1];
			second.onSessionUsable('523834112-a0');
			second.onClosed('523834112-a0', 'error'); // back to 1 s, not 2 s
			vi.advanceTimersByTime(1000);
			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(3);
		});

		it('a sources event does not forget the backoff of a dev-path direction', () => {
			new TranslatorProxy(mockWebSocket, { initialLanguages: ['es'] }, mockRuntime);
			mockWebSocket.emit('message', { data: mediaMessage('spk-1') });
			expect(MockedConnection).toHaveBeenCalledTimes(1);
			MockedConnection.mock.instances[0].onClosed('spk-1', 'error');
			mockWebSocket.emit('message', { data: sourcesMessage([], []) });
			mockWebSocket.emit('message', { data: mediaMessage('spk-1') });
			expect(MockedConnection).toHaveBeenCalledTimes(1); // still inside the 1 s backoff
			vi.advanceTimersByTime(1000);
			mockWebSocket.emit('message', { data: mediaMessage('spk-1') });
			expect(MockedConnection).toHaveBeenCalledTimes(2);
		});

		it('forgets the backoff of a direction the bridge drops from requests', () => {
			const first = requestOne();
			first.onClosed('523834112-a0', 'error');
			mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], []) });
			mockWebSocket.emit('message', { data: sourcesMessage(['523834112-a0'], ['523834112-a0.en']) });
			expect(MockedConnection).toHaveBeenCalledTimes(2);
			// Re-requested fresh: a failure now starts again from the 1 s base rather than a doubled wait.
			MockedConnection.mock.instances[1].onClosed('523834112-a0', 'error');
			vi.advanceTimersByTime(1000);
			mockWebSocket.emit('message', { data: mediaMessage('523834112-a0') });
			expect(MockedConnection).toHaveBeenCalledTimes(3);
		});
	});
});
