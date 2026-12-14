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

// The input stall fill of TranslatorConnection: when a source's frames stop (a mute), the connection appends
// the silence real time has put there, so the provider hears the pause and finishes the phrase it holds.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TranslatorConnection } from '../../src/TranslatorConnection';
import type { TranslationRuntime, OutboundWebSocketOptions } from '../../src/translate/runtime';

const TALK_TIMEOUT_MS = 300;

interface FakeWs {
	url: string;
	options?: OutboundWebSocketOptions;
	send: ReturnType<typeof vi.fn>;
	close: ReturnType<typeof vi.fn>;
	addEventListener: (type: string, cb: (ev?: any) => void) => void;
	readyState: number;
	fireOpen: () => void;
	fireMessage: (data: string) => void;
	fireClose: (code?: number) => void;
	sentTypes: () => string[];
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
		fireMessage: (data) => listeners.message?.({ data }),
		fireClose: (code = 1000) => listeners.close?.({ code, reason: '', wasClean: true }),
		sentTypes: () => send.mock.calls.map((c) => JSON.parse(c[0] as string).type),
	};
}

function makeHarness(
	configOverrides: Record<string, unknown> = {},
	decoderReady: Promise<void> = Promise.resolve(),
): { runtime: TranslationRuntime; sockets: FakeWs[] } {
	const sockets: FakeWs[] = [];
	const runtime: TranslationRuntime = {
		logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
		config: {
			provider: 'xai',
			openaiApiKey: '',
			xaiApiKey: 'x-key',
			translationModel: 'm',
			emitTranscripts: true,
			debug: false,
			translationUsageUrl: '',
			usageReportIntervalMs: 0,
			talkSilenceTimeoutMs: TALK_TIMEOUT_MS,
			// Pacing off: these tests drive the talk timer with raw provider bursts; pacing has its own tests
			// (TranslatorConnectionPacing.test.ts).
			paceLeadMs: 0,
			...configOverrides,
		},
		writeMetric: () => {},
		createMetricBatcher: () => ({ increment: () => {}, flush: () => {} }),
		createOutboundWebSocket: (url, options) => {
			const ws = makeFakeWebSocket(url, options);
			sockets.push(ws);
			return ws as any;
		},
		createOpusDecoder: () =>
			({
				ready: decoderReady,
				// One 20 ms frame of 24 kHz PCM per Opus frame, non-zero so it can be told from appended silence.
				decodeFrame: () => ({ audioData: new Uint8Array(960).fill(1), samplesDecoded: 480, sampleRate: 24000, channels: 1, errors: [] }),
				conceal: () => ({ audioData: new Uint8Array(0), samplesDecoded: 0, sampleRate: 24000, channels: 1, errors: [] }),
				reset: () => {},
				free: () => {},
			}) as any,
		createOpusEncoder: () =>
			({
				ready: Promise.resolve(),
				encodeFrame: () => [{ data: new Uint8Array([1, 2, 3]), inDtx: false, audioLevel: 23 }],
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

const mediaEvent = (tag: string, chunk: number) => ({ event: 'media', media: { tag, chunk, timestamp: chunk * 960, payload: 'AAAA' } });
const sessionCreated = () => JSON.stringify({ type: 'session.created', session: { id: 'sess_1', model: 'grok-realtime-translation-fast' } });
const sessionUpdated = () => JSON.stringify({ type: 'session.updated', session: { id: 'sess_1' } });

const TAG = '55555555-a0';

interface Append {
	bytes: number;
	silent: boolean;
}

/** Every append sent so far (session.update excluded): its PCM byte length and whether it is all zeros. */
function appends(ws: FakeWs): Append[] {
	return ws.send.mock.calls
		.map((c) => JSON.parse(c[0] as string))
		.filter((m) => m.type === 'session.input_audio_buffer.append')
		.map((m) => {
			const pcm = Buffer.from(m.audio, 'base64');
			return { bytes: pcm.length, silent: pcm.every((b) => b === 0) };
		});
}

const BYTES_PER_MS = 48; // 24 kHz, 16-bit mono
const FRAME: Append = { bytes: 960, silent: false };
const silence = (ms: number): Append => ({ bytes: ms * BYTES_PER_MS, silent: true });
/** Milliseconds of silence appended so far. */
const silenceMs = (ws: FakeWs) =>
	appends(ws)
		.filter((a) => a.silent)
		.reduce((sum, a) => sum + a.bytes, 0) / BYTES_PER_MS;
const frameCount = (ws: FakeWs) => appends(ws).filter((a) => !a.silent).length;

describe('TranslatorConnection input stall fill', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	async function open(
		options: Record<string, unknown> = {},
		{ connected = true, config = {}, decoderReady }: { connected?: boolean; config?: Record<string, unknown>; decoderReady?: Promise<void> } = {},
	) {
		const { runtime, sockets } = makeHarness({ idleCloseMs: 0, ...config }, decoderReady);
		const conn = new TranslatorConnection(TAG, { targetLanguage: 'nl', provider: 'xai', ...options }, runtime);
		await flushMicrotasks();
		const ws = sockets[0];
		ws.fireOpen();
		ws.fireMessage(sessionCreated());
		if (connected) ws.fireMessage(sessionUpdated());
		return { conn, ws, runtime };
	}

	/** Send `count` frames 20 ms apart, starting at chunk `from`. */
	async function speak(conn: TranslatorConnection, from: number, count: number) {
		for (let i = 0; i < count; i++) {
			conn.handleMediaEvent(mediaEvent(TAG, from + i));
			await vi.advanceTimersByTimeAsync(20);
		}
	}

	it('appends nothing extra while frames keep arriving', async () => {
		const { conn, ws } = await open();
		await speak(conn, 1, 100); // 2 s of continuous audio
		expect(appends(ws)).toEqual(new Array(100).fill(FRAME));
	});

	it('appends nothing before the first frame', async () => {
		const { ws } = await open();
		await vi.advanceTimersByTimeAsync(5000);
		expect(appends(ws)).toEqual([]);
	});

	it('fills a stall with silence in step with the clock, up to one second', async () => {
		const { conn, ws } = await open();
		conn.handleMediaEvent(mediaEvent(TAG, 1));
		await vi.advanceTimersByTimeAsync(499);
		expect(appends(ws)).toEqual([FRAME]); // not yet a stall

		await vi.advanceTimersByTimeAsync(1);
		// What real time has put after the frame's own 20 ms, at once.
		expect(appends(ws)).toEqual([FRAME, silence(480)]);

		await vi.advanceTimersByTimeAsync(100);
		expect(appends(ws)).toEqual([FRAME, silence(480), silence(100)]);

		// The budget ends the fill: one second in all, however long the mute lasts.
		await vi.advanceTimersByTimeAsync(60_000);
		expect(silenceMs(ws)).toBe(1000);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('takes a stall to start half a second after the last frame, however long the speech before it', async () => {
		const { conn, ws } = await open();
		await speak(conn, 1, 50); // the last frame 20 ms ago
		await vi.advanceTimersByTimeAsync(479);
		expect(silenceMs(ws)).toBe(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(silenceMs(ws)).toBe(480);
	});

	it('gives a short stall no more silence than it lasted, and a later stall a fresh budget', async () => {
		const { conn, ws } = await open();
		conn.handleMediaEvent(mediaEvent(TAG, 1));
		await vi.advanceTimersByTimeAsync(600); // stalled 600 ms, then the source resumes
		await speak(conn, 2, 50);
		expect(silenceMs(ws)).toBe(580); // the 600 ms less the frame's own 20
		expect(appends(ws).slice(0, 3)).toEqual([FRAME, silence(480), silence(100)]);

		await vi.advanceTimersByTimeAsync(10_000); // the mute
		expect(silenceMs(ws)).toBe(580 + 1000);
		expect(frameCount(ws)).toBe(51);
	});

	it('fills a second mute after one that spent the whole budget', async () => {
		const { conn, ws } = await open();
		conn.handleMediaEvent(mediaEvent(TAG, 1));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(silenceMs(ws)).toBe(1000);
		expect(vi.getTimerCount()).toBe(0);

		conn.handleMediaEvent(mediaEvent(TAG, 2)); // unmuted for a moment
		await vi.advanceTimersByTimeAsync(10_000);
		expect(silenceMs(ws)).toBe(2000);
	});

	it('does not take a repeated packet for the source resuming', async () => {
		const { conn, ws } = await open();
		await speak(conn, 1, 5);
		await vi.advanceTimersByTimeAsync(5000);
		expect(silenceMs(ws)).toBe(1000);

		conn.handleMediaEvent(mediaEvent(TAG, 3)); // an old packet again: discarded, and no new budget
		await vi.advanceTimersByTimeAsync(5000);
		expect(frameCount(ws)).toBe(5);
		expect(silenceMs(ws)).toBe(1000);
	});

	it('does not fill between frames that keep coming less than the threshold apart', async () => {
		// One frame per 400 ms is what a sender in Opus DTX sends while silent, if those frames get here.
		const reports: number[] = [];
		const { conn, ws } = await open({ onUsageReport: (seconds: number) => reports.push(seconds) });
		for (let i = 0; i < 10; i++) {
			conn.handleMediaEvent(mediaEvent(TAG, 1 + i));
			await vi.advanceTimersByTimeAsync(400);
		}
		expect(appends(ws)).toEqual(new Array(10).fill(FRAME));

		await vi.advanceTimersByTimeAsync(5000); // and then it stops
		expect(silenceMs(ws)).toBe(1000);
		conn.close();
		expect(reports.reduce((a, b) => a + b, 0)).toBeCloseTo(0.2, 5);
	});

	it('appends whole frames only, and carries the remainder into the next fill', async () => {
		const { conn, ws } = await open();
		conn.handleMediaEvent(mediaEvent(TAG, 1));
		vi.setSystemTime(Date.now() + 50); // the clock is 50 ms on when the check runs
		await vi.advanceTimersByTimeAsync(500);
		expect(appends(ws)).toEqual([FRAME, silence(520)]); // 530 ms uncovered
		await vi.advanceTimersByTimeAsync(100);
		expect(appends(ws)).toEqual([FRAME, silence(520), silence(100)]); // 110 ms uncovered
		await vi.advanceTimersByTimeAsync(5000);
		expect(silenceMs(ws)).toBe(1000);
	});

	it('does not report the silence as usage', async () => {
		const reports: number[] = [];
		const { conn } = await open({ onUsageReport: (seconds: number) => reports.push(seconds) });
		await speak(conn, 1, 50); // 1 s of audio
		await vi.advanceTimersByTimeAsync(5000);
		conn.close();
		expect(reports.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5);
	});

	it('does not count the silence toward the session being usable', async () => {
		const { conn } = await open();
		const usable = vi.fn();
		conn.onSessionUsable = usable;
		// 0.8 s of speech and 4 s of silence appended: over the 2 s mark only if the silence counted.
		for (let i = 0; i < 4; i++) {
			await speak(conn, 1 + i * 10, 10);
			await vi.advanceTimersByTimeAsync(3000);
		}
		expect(usable).not.toHaveBeenCalled();
	});

	it('holds the fill until the session is ready, then sends it after the buffered audio', async () => {
		const { conn, ws } = await open({}, { connected: false });
		conn.handleMediaEvent(mediaEvent(TAG, 1));
		await vi.advanceTimersByTimeAsync(3000); // stalled during the handshake
		expect(appends(ws)).toEqual([]);

		ws.fireMessage(sessionUpdated());
		expect(appends(ws)).toEqual([FRAME]);
		await vi.advanceTimersByTimeAsync(100);
		expect(appends(ws)).toEqual([FRAME, silence(1000)]);
	});

	it('holds the fill while frames wait for the decoder, so the silence follows the speech', async () => {
		let decoderIsReady!: () => void;
		const decoderReady = new Promise<void>((resolve) => (decoderIsReady = resolve));
		const { conn, ws } = await open({}, { decoderReady });
		await speak(conn, 1, 5);
		await vi.advanceTimersByTimeAsync(2000);
		expect(appends(ws)).toEqual([]);

		decoderIsReady();
		await flushMicrotasks();
		await vi.advanceTimersByTimeAsync(100);
		expect(appends(ws)).toEqual([...new Array(5).fill(FRAME), silence(1000)]);
	});

	it('fills a stall on OpenAI, after audio that arrived before the socket opened', async () => {
		const { runtime, sockets } = makeHarness({ idleCloseMs: 0, provider: 'openai', openaiApiKey: 'k' });
		const conn = new TranslatorConnection(TAG, { targetLanguage: 'nl', provider: 'openai' }, runtime);
		await flushMicrotasks();
		conn.handleMediaEvent(mediaEvent(TAG, 1));
		await vi.advanceTimersByTimeAsync(100);
		sockets[0].fireOpen();
		await vi.advanceTimersByTimeAsync(5000);
		expect(appends(sockets[0])[0]).toEqual(FRAME);
		expect(frameCount(sockets[0])).toBe(1);
		expect(silenceMs(sockets[0])).toBe(1000);
	});

	it('gives the stall up, with one warning, when the append fails', async () => {
		const { conn, ws, runtime } = await open();
		conn.handleMediaEvent(mediaEvent(TAG, 1));
		const sent = ws.send.mock.calls.length;
		ws.send.mockImplementation(() => {
			throw new Error('socket gone');
		});
		await vi.advanceTimersByTimeAsync(5000);
		expect(ws.send.mock.calls.length).toBe(sent + 1); // one attempt, not one per step
		expect(runtime.logger.warn).toHaveBeenCalledTimes(1);
		expect(runtime.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Stopped appending silence/));
		expect(vi.getTimerCount()).toBe(0);
	});

	it('does not keep an idle direction open: the idle close still counts from the last frame', async () => {
		const { conn, ws } = await open({}, { config: { idleCloseMs: 2000 } });
		const closed = vi.fn();
		conn.onClosed = closed;
		conn.handleMediaEvent(mediaEvent(TAG, 1));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(silenceMs(ws)).toBe(1000);
		expect(closed).toHaveBeenCalledWith(TAG, 'idle');
		expect(vi.getTimerCount()).toBe(0);
	});

	it('stops when the provider closes in the middle of a fill', async () => {
		const { conn, ws } = await open();
		const closed = vi.fn();
		conn.onClosed = closed;
		conn.handleMediaEvent(mediaEvent(TAG, 1));
		await vi.advanceTimersByTimeAsync(700);
		expect(silenceMs(ws)).toBe(680);
		const sent = ws.send.mock.calls.length;

		ws.fireClose(1006);
		await vi.advanceTimersByTimeAsync(5000);
		expect(ws.send.mock.calls.length).toBe(sent);
		expect(closed).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('stops with the connection', async () => {
		const { conn, ws } = await open();
		conn.handleMediaEvent(mediaEvent(TAG, 1));
		await vi.advanceTimersByTimeAsync(700);
		const sent = ws.send.mock.calls.length;
		conn.close();
		await vi.advanceTimersByTimeAsync(5000);
		// session.close may follow; no append does.
		expect(appends(ws).length).toBe(4);
		expect(ws.send.mock.calls.length).toBeLessThanOrEqual(sent + 1);
		expect(vi.getTimerCount()).toBe(0);
	});
});
