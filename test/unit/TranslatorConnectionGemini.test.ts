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

// The Gemini provider path of TranslatorConnection (gemini-4-live-translate on the Live API): the setup
// sent on open, audio gated until setupComplete, JSON in binary frames, transcript fragments finalized at
// the talk-stop silence, failures reported as close frames, the idle close before the server's inactivity
// close, and the goAway before the session cap.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TranslatorConnection, type TranslatorCloseReason } from '../../src/TranslatorConnection';
import type { TranslationRuntime, OutboundWebSocketOptions } from '../../src/translate/runtime';

const TALK_TIMEOUT_MS = 300;
const TAG = '66666666-a0';
// After a goAway the connection waits for this much quiet source audio (GO_AWAY_QUIET_MS) before it closes.
const GO_AWAY_QUIET_MS = 5_000;
const GO_AWAY_CHECK_MS = 250;

// The PCM the fake decoder returns for each media frame: silence, or a loud tone when a test sets it.
const SILENT_FRAME = new Uint8Array(960);
const LOUD_FRAME = (() => {
	const pcm = new Uint8Array(960);
	const view = new DataView(pcm.buffer);
	for (let i = 0; i < 480; i++) view.setInt16(i * 2, i % 2 ? 8000 : -8000, true);
	return pcm;
})();
let decodedFrame = SILENT_FRAME;
// Whether the fake encoder flags its frames as DTX (silence), which the connection drops.
let encodedInDtx = false;

interface FakeWs {
	url: string;
	options?: OutboundWebSocketOptions;
	send: ReturnType<typeof vi.fn>;
	close: ReturnType<typeof vi.fn>;
	addEventListener: (type: string, cb: (ev?: any) => void) => void;
	readyState: number;
	fireOpen: () => void;
	/** A server message as Gemini sends it: JSON in a binary frame (an ArrayBuffer). */
	fireMessage: (message: unknown) => void;
	/** Raw message data, as the runtime hands it over. */
	fireRaw: (data: unknown) => void;
	fireClose: (code?: number, reason?: string) => void;
	sent: () => any[];
}

function makeFakeWebSocket(url: string, options?: OutboundWebSocketOptions): FakeWs {
	const listeners: Record<string, (ev?: any) => void> = {};
	const send = vi.fn();
	return {
		url,
		options,
		send,
		close: vi.fn(),
		addEventListener: (type, cb) => {
			listeners[type] = cb;
		},
		readyState: 1,
		fireOpen: () => listeners.open?.(),
		fireMessage: (message) => {
			const bytes = new TextEncoder().encode(JSON.stringify(message));
			listeners.message?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
		},
		fireRaw: (data) => listeners.message?.({ data }),
		fireClose: (code = 1000, reason = '') => listeners.close?.({ code, reason, wasClean: true }),
		sent: () => send.mock.calls.map((c) => JSON.parse(c[0] as string)),
	};
}

function makeHarness(configOverrides: Record<string, unknown> = {}): { runtime: TranslationRuntime; sockets: FakeWs[] } {
	const sockets: FakeWs[] = [];
	const runtime: TranslationRuntime = {
		logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
		config: {
			provider: 'gemini',
			openaiApiKey: '',
			geminiApiKey: 'g-key',
			translationModel: 'm',
			emitTranscripts: true,
			debug: false,
			translationUsageUrl: '',
			usageReportIntervalMs: 0,
			talkSilenceTimeoutMs: TALK_TIMEOUT_MS,
			// Pacing off: these tests drive the talk timer with raw provider audio; pacing has its own tests.
			paceLeadMs: 0,
			...configOverrides,
		},
		writeMetric: vi.fn(),
		createMetricBatcher: () => ({ increment: () => {}, flush: () => {} }),
		createOutboundWebSocket: (url, options) => {
			const ws = makeFakeWebSocket(url, options);
			sockets.push(ws);
			return ws as any;
		},
		createOpusDecoder: () =>
			({
				ready: Promise.resolve(),
				// One 20 ms frame of 24 kHz PCM per Opus frame.
				decodeFrame: () => ({ audioData: decodedFrame.slice(), samplesDecoded: 480, sampleRate: 24000, channels: 1, errors: [] }),
				conceal: () => ({ audioData: new Uint8Array(0), samplesDecoded: 0, sampleRate: 24000, channels: 1, errors: [] }),
				reset: () => {},
				free: () => {},
			}) as any,
		createOpusEncoder: () =>
			({
				ready: Promise.resolve(),
				encodeFrame: () => [{ data: new Uint8Array([1, 2, 3]), inDtx: encodedInDtx, audioLevel: 23 }],
				reset: () => {},
				free: () => {},
			}) as any,
		buildServerInfo: () => undefined,
	};
	return { runtime, sockets };
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 20; i++) await Promise.resolve();
}

const mediaEvent = (chunk: number) => ({ event: 'media', media: { tag: TAG, chunk, timestamp: chunk * 960, payload: 'AAAA' } });
const setupComplete = () => ({ setupComplete: {} });
const audio = () => ({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }] } } });
const transcript = (text: string) => ({ serverContent: { outputTranscription: { text, languageCode: 'es' } } });

describe('TranslatorConnection on Gemini', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		decodedFrame = SILENT_FRAME;
		encodedInDtx = false;
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	async function open(configOverrides: Record<string, unknown> = {}) {
		const { runtime, sockets } = makeHarness(configOverrides);
		const conn = new TranslatorConnection(TAG, { targetLanguage: 'es', provider: 'gemini' }, runtime);
		const transcripts: Array<[string, boolean]> = [];
		const closed: TranslatorCloseReason[] = [];
		const errors: unknown[] = [];
		const frames: number[] = [];
		const talks: string[] = [];
		conn.onTranscription = (text, _lang, isInterim) => transcripts.push([text, isInterim]);
		conn.onClosed = (_tag, reason) => closed.push(reason);
		conn.onError = (_tag, err) => errors.push(err);
		conn.onAudioFrame = (_tag, chunk) => frames.push(chunk);
		conn.onTalkStart = () => talks.push('start');
		conn.onTalkStop = () => talks.push('stop');
		await flushMicrotasks();
		expect(sockets).toHaveLength(1);
		return { conn, ws: sockets[0], transcripts, closed, errors, frames, talks, runtime };
	}

	async function ready(configOverrides: Record<string, unknown> = {}) {
		const opened = await open(configOverrides);
		opened.ws.fireOpen();
		opened.ws.fireMessage(setupComplete());
		return opened;
	}

	it('opens the Live API endpoint with the key as an API key, not a bearer token', async () => {
		const { ws } = await open();
		expect(ws.url).toBe(
			'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
		);
		expect(ws.options).toEqual({ protocols: [], apiKey: { header: 'x-goog-api-key', value: 'g-key' } });
	});

	it('sends setup on open, and audio only after setupComplete', async () => {
		const { conn, ws } = await open();
		ws.fireOpen();
		expect(ws.sent()).toHaveLength(1);
		expect(ws.sent()[0].setup.generationConfig.translationConfig).toEqual({ targetLanguageCode: 'es' });

		// Audio arriving before the session is ready is buffered, not sent.
		conn.handleMediaEvent(mediaEvent(1));
		conn.handleMediaEvent(mediaEvent(2));
		expect(ws.sent()).toHaveLength(1);

		ws.fireMessage(setupComplete());
		expect(ws.sent()).toHaveLength(2);
		const flushed = ws.sent()[1];
		expect(flushed.realtimeInput.audio.mimeType).toBe('audio/pcm;rate=24000');
		// The flush carries both buffered 20 ms frames in one message.
		expect(Buffer.from(flushed.realtimeInput.audio.data, 'base64').length).toBe(2 * 960);

		// Later audio streams straight through.
		conn.handleMediaEvent(mediaEvent(3));
		expect(ws.sent()).toHaveLength(3);
	});

	it('fails the direction when setupComplete does not come', async () => {
		const { ws, closed, errors } = await open();
		ws.fireOpen();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(String(errors[0])).toMatch(/Gemini session handshake timed out/);
		expect(closed).toEqual(['error']);
		expect(ws.close).toHaveBeenCalled();
	});

	it('re-encodes translated audio and brackets it in a talk', async () => {
		const { ws, frames, talks } = await ready();
		ws.fireMessage(audio());
		ws.fireMessage(audio());
		expect(frames).toHaveLength(2);
		expect(talks).toEqual(['start']);
		await vi.advanceTimersByTimeAsync(TALK_TIMEOUT_MS + 1000);
		expect(talks).toEqual(['start', 'stop']);
	});

	it('parses a text frame and a typed-array frame too, and logs a frame that is not JSON', async () => {
		const { conn, ws, frames, runtime, errors } = await open();
		ws.fireOpen();
		ws.fireRaw(JSON.stringify(setupComplete()));
		conn.handleMediaEvent(mediaEvent(1));
		expect(ws.sent()).toHaveLength(2); // setup + audio: the text frame made the session ready
		ws.fireRaw(new TextEncoder().encode(JSON.stringify(audio())));
		expect(frames).toHaveLength(1);
		ws.fireRaw(new Uint8Array([0xff, 0x00]).buffer);
		expect(runtime.logger.error).toHaveBeenCalledWith(expect.stringMatching(/Failed to parse Gemini message as JSON/));
		expect(errors).toEqual([]);
	});

	it('forwards transcript fragments as interims and emits their concatenation as the final at the silence', async () => {
		const { ws, transcripts } = await ready();
		ws.fireMessage(audio());
		ws.fireMessage(transcript('Buenos días'));
		ws.fireMessage(transcript(' a todos.'));
		expect(transcripts).toEqual([
			['Buenos días', true],
			[' a todos.', true],
		]);
		await vi.advanceTimersByTimeAsync(TALK_TIMEOUT_MS + 1000);
		expect(transcripts[2]).toEqual(['Buenos días a todos.', false]);
	});

	it('trims the final of a run that starts with a fragment that starts with a space', async () => {
		const { ws, transcripts } = await ready();
		ws.fireMessage(audio());
		ws.fireMessage(transcript(' gas'));
		ws.fireMessage(transcript(' incoloro, '));
		await vi.advanceTimersByTimeAsync(TALK_TIMEOUT_MS + 1000);
		expect(transcripts.filter(([, interim]) => !interim)).toEqual([['gas incoloro,', false]]);
	});

	it('ignores the source transcript and the per-second bookkeeping', async () => {
		const { ws, transcripts, frames, errors, closed } = await ready();
		ws.fireMessage({ serverContent: { inputTranscription: { text: 'Good morning', languageCode: 'en' } } });
		ws.fireMessage({ serverContent: {}, usageMetadata: { promptTokenCount: 25, responseTokenCount: 25 } });
		ws.fireMessage({ sessionResumptionUpdate: { newHandle: 'h', resumable: true } });
		expect(transcripts).toEqual([]);
		expect(frames).toEqual([]);
		expect(errors).toEqual([]);
		expect(closed).toEqual([]);
	});

	it('reports a refused setup (close 1007) as an error with the reason', async () => {
		const { ws, closed, errors, runtime } = await open();
		ws.fireOpen();
		ws.fireMessage(setupComplete());
		ws.fireClose(1007, 'target_language_code is not a valid BCP-47 language code.');
		expect(errors).toHaveLength(1);
		expect(String(errors[0])).toMatch(/Gemini refused the session \(close 1007\): target_language_code/);
		expect(closed).toEqual(['error']);
		expect(runtime.logger.error).toHaveBeenCalled();
	});

	it('counts a refused setup in the close_<code> metric', async () => {
		const { ws, runtime } = await ready();
		ws.fireClose(1007, 'bad');
		expect(runtime.writeMetric).toHaveBeenCalledWith(expect.objectContaining({ name: 'gemini_api_error', errorType: 'close_1007' }));
	});

	it('names GEMINI_TRANSLATION_MODEL when the server does not know the model', async () => {
		const { ws, closed, errors } = await open();
		ws.fireOpen();
		ws.fireClose(1008, 'models/gemini-x is not found for API version v1beta, or is not supported for bidiGenerateContent.');
		expect(String(errors[0])).toMatch(/GEMINI_TRANSLATION_MODEL/);
		expect(closed).toEqual(['error']);
	});

	it('treats the server inactivity close (1008) as a provider drop, not an error', async () => {
		const { ws, closed, errors, runtime } = await ready({ idleCloseMs: 0 });
		await vi.advanceTimersByTimeAsync(120_000);
		ws.fireClose(1008, 'Session closed due to client inactivity.');
		expect(errors).toEqual([]);
		expect(closed).toEqual(['remote']);
		expect(runtime.logger.warn).not.toHaveBeenCalled();
		expect(runtime.logger.info).toHaveBeenCalledWith(expect.stringMatching(/closed the session .* for inactivity \(close 1008\)/));
		expect(runtime.writeMetric).not.toHaveBeenCalled();
	});

	it('warns and counts a close with an unexpected code, and reopens as after any drop', async () => {
		const { ws, closed, errors, runtime } = await ready();
		await vi.advanceTimersByTimeAsync(60_000);
		ws.fireClose(4000, 'something');
		expect(errors).toEqual([]);
		expect(closed).toEqual(['remote']);
		expect(runtime.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/closed the session .* with code 4000: something/));
		expect(runtime.writeMetric).toHaveBeenCalledWith(expect.objectContaining({ name: 'gemini_api_error', errorType: 'close_4000' }));
	});

	it('does not warn on a normal close', async () => {
		const { ws, closed, runtime } = await ready();
		await vi.advanceTimersByTimeAsync(60_000);
		ws.fireClose(1000, '');
		expect(closed).toEqual(['remote']);
		expect(runtime.logger.warn).not.toHaveBeenCalled();
		expect(runtime.writeMetric).not.toHaveBeenCalled();
	});

	it('ignores a failure close that comes after its own close', async () => {
		const { conn, ws, errors, runtime } = await ready();
		conn.close();
		ws.fireClose(1007, 'late');
		expect(errors).toEqual([]);
		expect(runtime.logger.error).not.toHaveBeenCalled();
	});

	it('fails the direction on audio in a format the encoder cannot take, and drops the rest of the message', async () => {
		const { ws, closed, errors, frames, transcripts, runtime } = await ready();
		ws.fireMessage({
			serverContent: {
				modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=16000', data: 'AAAA' } }] },
				outputTranscription: { text: ' hola' },
			},
		});
		expect(frames).toEqual([]);
		expect(transcripts).toEqual([]);
		expect(String(errors[0])).toMatch(/unsupported_audio_format/);
		expect(closed).toEqual(['error']);
		expect(runtime.writeMetric).toHaveBeenCalledWith(expect.objectContaining({ name: 'gemini_api_error', errorType: 'audio_format' }));
	});

	it('fails the direction on an error message', async () => {
		const { ws, closed, errors } = await ready();
		ws.fireMessage({ error: { code: 400, message: 'bad request' } });
		expect(String(errors[0])).toMatch(/bad request/);
		expect(closed).toEqual(['error']);
	});

	it('emits no final for a run of whitespace-only fragments', async () => {
		const { ws, transcripts } = await ready();
		ws.fireMessage(audio());
		ws.fireMessage(transcript(' '));
		ws.fireMessage(transcript('  '));
		await vi.advanceTimersByTimeAsync(TALK_TIMEOUT_MS + 1000);
		expect(transcripts.filter(([, interim]) => !interim)).toEqual([]);
	});

	it('does not report the session usable before translated audio comes back', async () => {
		const { conn, ws } = await ready();
		const usable = vi.fn();
		conn.onSessionUsable = usable;
		for (let chunk = 1; chunk <= 150; chunk++) conn.handleMediaEvent(mediaEvent(chunk));
		await flushMicrotasks();
		expect(usable).not.toHaveBeenCalled();
		ws.fireMessage(audio());
		expect(usable).toHaveBeenCalledTimes(1);
	});

	it('does not count translated silence (DTX) as translated audio for the usable report', async () => {
		const { conn, ws } = await ready();
		const usable = vi.fn();
		conn.onSessionUsable = usable;
		for (let chunk = 1; chunk <= 150; chunk++) conn.handleMediaEvent(mediaEvent(chunk));
		await flushMicrotasks();
		encodedInDtx = true;
		ws.fireMessage(audio());
		expect(usable).not.toHaveBeenCalled();
		encodedInDtx = false;
		ws.fireMessage(audio());
		expect(usable).toHaveBeenCalledTimes(1);
	});

	it('closes an idle direction after 100 s by default, before the server inactivity close', async () => {
		const { conn, closed } = await ready();
		// The last frame comes 1 s after the connection opened, out of step with a check every 25 s.
		await vi.advanceTimersByTimeAsync(1_000);
		conn.handleMediaEvent(mediaEvent(1));
		await vi.advanceTimersByTimeAsync(99_000);
		expect(closed).toEqual([]);
		// The check runs at least every 5 s, so the close comes well before the server's 120 s.
		await vi.advanceTimersByTimeAsync(6_000);
		expect(closed).toEqual(['idle']);
	});

	it('neither warns nor counts a close that follows its own close()', async () => {
		const { conn, ws, runtime } = await ready();
		conn.close();
		ws.fireClose(1006, '');
		expect(runtime.logger.warn).not.toHaveBeenCalled();
		expect(runtime.writeMetric).not.toHaveBeenCalled();
	});

	it('appends the stall fill only after the audio buffered behind setup has gone out', async () => {
		const { conn, ws } = await open();
		ws.fireOpen();
		decodedFrame = LOUD_FRAME;
		for (let chunk = 1; chunk <= 10; chunk++) {
			conn.handleMediaEvent(mediaEvent(chunk));
			await vi.advanceTimersByTimeAsync(20);
		}
		// The source stops while the session is still in setup: nothing is appended yet.
		await vi.advanceTimersByTimeAsync(1_000);
		expect(ws.sent().filter((m) => m.realtimeInput)).toEqual([]);
		ws.fireMessage(setupComplete());
		await vi.advanceTimersByTimeAsync(0);
		expect(ws.sent().filter((m) => m.realtimeInput)).toHaveLength(1);
		// The next stall check fills the stall that is still in progress.
		await vi.advanceTimersByTimeAsync(500);
		const appended = ws.sent().filter((m) => m.realtimeInput);
		// The buffered audio first, then the silence of the stall that is still in progress.
		expect(appended.length).toBeGreaterThanOrEqual(2);
		const isSilence = (m: any) => [...atob(m.realtimeInput.audio.data)].every((c) => c === '\0');
		expect(isSilence(appended[0])).toBe(false);
		expect(isSilence(appended[appended.length - 1])).toBe(true);
	});

	describe('default pacing', () => {
		it('passes a stream at about real time through as it arrives', async () => {
			const { ws, frames } = await ready({ paceLeadMs: undefined });
			for (let i = 1; i <= 100; i++) {
				ws.fireMessage(audio());
				expect(frames).toHaveLength(i);
				await vi.advanceTimersByTimeAsync(20);
			}
		});

		it('paces a burst that runs more than 1 s ahead of real time', async () => {
			const { ws, frames } = await ready({ paceLeadMs: undefined });
			for (let i = 0; i < 150; i++) ws.fireMessage(audio());
			// 3 s of audio at once: about the first second goes out, the rest waits for real time.
			expect(frames.length).toBeLessThan(150);
			await vi.advanceTimersByTimeAsync(3_000);
			expect(frames).toHaveLength(150);
		});
	});

	describe('goAway', () => {
		it('with nothing playing and a quiet source, closes after the quiet period as "remote", so the next frame reopens the direction', async () => {
			const { ws, closed, runtime } = await ready();
			await vi.advanceTimersByTimeAsync(60_000);
			ws.fireMessage({ goAway: { timeLeft: '50s' } });
			// The source may have spoken just before the goAway: the quiet period starts at the goAway.
			await vi.advanceTimersByTimeAsync(GO_AWAY_QUIET_MS - GO_AWAY_CHECK_MS);
			expect(closed).toEqual([]);
			await vi.advanceTimersByTimeAsync(2 * GO_AWAY_CHECK_MS);
			expect(closed).toEqual(['remote']);
			expect(ws.close).toHaveBeenCalled();
			expect(runtime.logger.info).toHaveBeenCalledWith(expect.stringMatching(/will end the session.*time left: 50000 ms/));
		});

		it('during a talk, closes at its end when the source is quiet', async () => {
			const { ws, closed, talks } = await ready();
			await vi.advanceTimersByTimeAsync(60_000);
			ws.fireMessage(audio());
			ws.fireMessage({ goAway: { timeLeft: '50s' } });
			expect(closed).toEqual([]);
			// The phrase goes on past the quiet period.
			for (let t = 0; t < GO_AWAY_QUIET_MS + 500; t += 200) {
				ws.fireMessage(audio());
				await vi.advanceTimersByTimeAsync(200);
			}
			expect(closed).toEqual([]);
			await vi.advanceTimersByTimeAsync(TALK_TIMEOUT_MS + 100);
			expect(talks).toEqual(['start', 'stop']);
			expect(closed).toEqual(['remote']);
		});

		it('does not close while the source speaks, though nothing plays: its translation is still to come', async () => {
			const { conn, ws, closed } = await ready();
			await vi.advanceTimersByTimeAsync(60_000);
			ws.fireMessage({ goAway: { timeLeft: '50s' } });
			decodedFrame = LOUD_FRAME;
			for (let chunk = 1; chunk <= 150; chunk++) {
				conn.handleMediaEvent(mediaEvent(chunk));
				await vi.advanceTimersByTimeAsync(20);
			}
			expect(closed).toEqual([]);
			// The source goes quiet: the close follows the quiet period.
			decodedFrame = SILENT_FRAME;
			for (let chunk = 151; chunk <= 200; chunk++) {
				conn.handleMediaEvent(mediaEvent(chunk));
				await vi.advanceTimersByTimeAsync(20);
			}
			expect(closed).toEqual([]);
			await vi.advanceTimersByTimeAsync(GO_AWAY_QUIET_MS);
			expect(closed).toEqual(['remote']);
		});

		it('waits for a translation that starts a few seconds after the last speech', async () => {
			const { conn, ws, closed, frames } = await ready();
			await vi.advanceTimersByTimeAsync(60_000);
			ws.fireMessage({ goAway: { timeLeft: '50s' } });
			// The source speaks its last sentence for 1 s, then goes quiet.
			decodedFrame = LOUD_FRAME;
			for (let chunk = 1; chunk <= 50; chunk++) {
				conn.handleMediaEvent(mediaEvent(chunk));
				await vi.advanceTimersByTimeAsync(20);
			}
			// Its translation starts 3 s later (Gemini: about 2 s after the speech).
			await vi.advanceTimersByTimeAsync(3_000);
			expect(closed).toEqual([]);
			for (let i = 0; i < 10; i++) {
				ws.fireMessage(audio());
				await vi.advanceTimersByTimeAsync(100);
			}
			expect(frames.length).toBeGreaterThan(0);
			expect(closed).toEqual([]);
			await vi.advanceTimersByTimeAsync(GO_AWAY_QUIET_MS);
			expect(closed).toEqual(['remote']);
		});

		it('closes after the quiet period while the source keeps sending silent frames', async () => {
			const { conn, ws, closed } = await ready();
			await vi.advanceTimersByTimeAsync(60_000);
			ws.fireMessage({ goAway: { timeLeft: '50s' } });
			decodedFrame = SILENT_FRAME;
			let chunk = 1;
			for (; chunk <= (GO_AWAY_QUIET_MS - GO_AWAY_CHECK_MS) / 20; chunk++) {
				conn.handleMediaEvent(mediaEvent(chunk));
				await vi.advanceTimersByTimeAsync(20);
			}
			expect(closed).toEqual([]);
			for (const end = chunk + (2 * GO_AWAY_CHECK_MS) / 20; chunk < end; chunk++) {
				conn.handleMediaEvent(mediaEvent(chunk));
				await vi.advanceTimersByTimeAsync(20);
			}
			expect(closed).toEqual(['remote']);
		});

		it('with no time left named, closes 45 s after the goAway at the latest', async () => {
			const { conn, ws, closed, runtime } = await ready();
			await vi.advanceTimersByTimeAsync(60_000);
			ws.fireMessage({ goAway: {} });
			expect(runtime.logger.info).toHaveBeenCalledWith(expect.stringMatching(/time left: not given\).*at the latest in 45000 ms/));
			decodedFrame = LOUD_FRAME;
			const goAwayAt = Date.now();
			for (let chunk = 1; closed.length === 0 && chunk < 5000; chunk++) {
				conn.handleMediaEvent(mediaEvent(chunk));
				await vi.advanceTimersByTimeAsync(100);
			}
			expect(closed).toEqual(['remote']);
			expect(Date.now() - goAwayAt).toBeGreaterThanOrEqual(45_000);
			expect(Date.now() - goAwayAt).toBeLessThan(45_000 + 200);
		});

		it('logs a time left it cannot read, and uses the default', async () => {
			const { ws, runtime } = await ready();
			ws.fireMessage({ goAway: { timeLeft: 'soon' } });
			expect(runtime.logger.info).toHaveBeenCalledWith(expect.stringMatching(/time left: unreadable: "soon"\).*at the latest in 45000 ms/));
		});

		it('with less time left than the margin, closes at once', async () => {
			const { ws, closed } = await ready();
			ws.fireMessage(audio());
			ws.fireMessage({ goAway: { timeLeft: '3s' } });
			await vi.advanceTimersByTimeAsync(0);
			expect(closed).toEqual(['remote']);
		});

		it('with the talk timer disabled, closes at the deadline while audio plays', async () => {
			const { ws, closed } = await ready({ talkSilenceTimeoutMs: 0 });
			ws.fireMessage(audio());
			ws.fireMessage({ goAway: { timeLeft: '10s' } });
			await vi.advanceTimersByTimeAsync(5_000 - 10);
			expect(closed).toEqual([]);
			await vi.advanceTimersByTimeAsync(20);
			expect(closed).toEqual(['remote']);
		});

		it('with pacing on, waits for the queued frames to play out', async () => {
			const { ws, closed, frames } = await ready({ paceLeadMs: 100 });
			// About 8 s of translated audio in one burst, longer than the quiet period: the pacer releases it at
			// real time.
			for (let i = 0; i < 400; i++) ws.fireMessage(audio());
			ws.fireMessage({ goAway: { timeLeft: '50s' } });
			await vi.advanceTimersByTimeAsync(GO_AWAY_QUIET_MS + GO_AWAY_CHECK_MS);
			expect(closed).toEqual([]);
			await vi.advanceTimersByTimeAsync(8_000 - GO_AWAY_QUIET_MS + TALK_TIMEOUT_MS + GO_AWAY_CHECK_MS);
			expect(frames).toHaveLength(400);
			expect(closed).toEqual(['remote']);
		});

		it('closes at the latest 5 s before the time the server named, when the talk does not end', async () => {
			const { ws, closed } = await ready();
			await vi.advanceTimersByTimeAsync(60_000);
			ws.fireMessage(audio());
			const goAwayAt = Date.now();
			ws.fireMessage({ goAway: { timeLeft: '20s' } });
			// Continuous speech: the talk never pauses.
			for (let i = 0; i < 100; i++) {
				ws.fireMessage(audio());
				await vi.advanceTimersByTimeAsync(200);
				if (closed.length > 0) break;
			}
			expect(closed).toEqual(['remote']);
			// 15 s after the goAway (20 s minus the 5 s margin), within one 200 ms step.
			expect(Date.now() - goAwayAt).toBeGreaterThanOrEqual(15_000);
			expect(Date.now() - goAwayAt).toBeLessThan(15_000 + 400);
		});

		it('leaves no timer behind when it closes after a goAway', async () => {
			const { conn, ws } = await ready();
			ws.fireMessage({ goAway: { timeLeft: '50s' } });
			expect(vi.getTimerCount()).toBeGreaterThan(0);
			conn.close();
			expect(vi.getTimerCount()).toBe(0);
		});

		it('a second goAway changes nothing', async () => {
			const { ws, closed } = await ready();
			await vi.advanceTimersByTimeAsync(60_000);
			ws.fireMessage(audio());
			ws.fireMessage({ goAway: { timeLeft: '50s' } });
			ws.fireMessage({ goAway: { timeLeft: '1s' } });
			expect(closed).toEqual([]);
			await vi.advanceTimersByTimeAsync(TALK_TIMEOUT_MS + 100);
			expect(closed).toEqual([]);
			await vi.advanceTimersByTimeAsync(GO_AWAY_QUIET_MS);
			expect(closed).toEqual(['remote']);
		});
	});
});
