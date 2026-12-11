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

function makeHarness(configOverrides: Record<string, unknown> = {}): { runtime: TranslationRuntime; sockets: FakeWs[] } {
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
				ready: Promise.resolve(),
				// One 20 ms frame of 24 kHz PCM per Opus frame.
				decodeFrame: () => ({ audioData: new Uint8Array(960), samplesDecoded: 480, sampleRate: 24000, channels: 1, errors: [] }),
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

/** PCM byte length of every append sent so far (session.update excluded). */
function appendSizes(ws: FakeWs): number[] {
	return ws.send.mock.calls
		.map((c) => JSON.parse(c[0] as string))
		.filter((m) => m.type === 'session.input_audio_buffer.append')
		.map((m) => Buffer.from(m.audio, 'base64').length);
}

function allZero(ws: FakeWs, index: number): boolean {
	const appends = ws.send.mock.calls.map((c) => JSON.parse(c[0] as string)).filter((m) => m.type === 'session.input_audio_buffer.append');
	return Buffer.from(appends[index].audio, 'base64').every((b) => b === 0);
}

const BYTES_PER_MS = 48; // 24 kHz, 16-bit mono

describe('TranslatorConnection input stall fill', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	async function open(options: Record<string, unknown> = {}, connected = true) {
		const { runtime, sockets } = makeHarness({ idleCloseMs: 0 });
		const conn = new TranslatorConnection(TAG, { targetLanguage: 'nl', provider: 'xai', ...options }, runtime);
		await flushMicrotasks();
		const ws = sockets[0];
		ws.fireOpen();
		ws.fireMessage(sessionCreated());
		if (connected) ws.fireMessage(sessionUpdated());
		return { conn, ws };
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
		expect(appendSizes(ws)).toEqual(new Array(100).fill(960));
	});

	it('appends nothing before the first frame', async () => {
		const { ws } = await open();
		await vi.advanceTimersByTimeAsync(5000);
		expect(appendSizes(ws)).toEqual([]);
	});

	it('fills a stall with silence in step with the clock, up to one second', async () => {
		const { conn, ws } = await open();
		conn.handleMediaEvent(mediaEvent(TAG, 1));
		await vi.advanceTimersByTimeAsync(199);
		expect(appendSizes(ws)).toEqual([960]); // not yet a stall

		await vi.advanceTimersByTimeAsync(1);
		// The 200 ms that passed since the frame, at once.
		expect(appendSizes(ws)).toEqual([960, 200 * BYTES_PER_MS]);
		expect(allZero(ws, 1)).toBe(true);

		await vi.advanceTimersByTimeAsync(100);
		expect(appendSizes(ws)).toEqual([960, 200 * BYTES_PER_MS, 100 * BYTES_PER_MS]);

		// The budget ends the fill: one second in all, however long the mute lasts.
		await vi.advanceTimersByTimeAsync(60_000);
		const silence = appendSizes(ws).slice(1);
		expect(silence.reduce((a, b) => a + b, 0)).toBe(1000 * BYTES_PER_MS);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('gives a short stall only the silence it lasted, and a later stall a fresh budget', async () => {
		const { conn, ws } = await open();
		conn.handleMediaEvent(mediaEvent(TAG, 1));
		await vi.advanceTimersByTimeAsync(300); // stalled 300 ms, then the source resumes
		await speak(conn, 2, 50);
		const afterFirst = appendSizes(ws);
		expect(afterFirst.filter((n) => n !== 960).reduce((a, b) => a + b, 0)).toBe(300 * BYTES_PER_MS);

		await vi.advanceTimersByTimeAsync(10_000); // the mute
		const silence = appendSizes(ws).slice(afterFirst.length);
		// The last frame was 20 ms before the mute began in this clock; a full second follows it.
		expect(silence.reduce((a, b) => a + b, 0)).toBe(1000 * BYTES_PER_MS);
	});

	it('does not bill the silence', async () => {
		const reports: number[] = [];
		const { conn } = await open({ onUsageReport: (seconds: number) => reports.push(seconds) });
		await speak(conn, 1, 50); // 1 s of audio
		await vi.advanceTimersByTimeAsync(5000);
		conn.close();
		expect(reports.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5);
	});

	it('holds the fill until the session is ready, then sends it after the buffered audio', async () => {
		const { conn, ws } = await open({}, false);
		conn.handleMediaEvent(mediaEvent(TAG, 1));
		await vi.advanceTimersByTimeAsync(3000); // stalled during the handshake
		expect(appendSizes(ws)).toEqual([]);

		ws.fireMessage(sessionUpdated());
		expect(appendSizes(ws)).toEqual([960]);
		await vi.advanceTimersByTimeAsync(100);
		expect(appendSizes(ws)).toEqual([960, 1000 * BYTES_PER_MS]);
	});

	it('stops with the connection', async () => {
		const { conn, ws } = await open();
		conn.handleMediaEvent(mediaEvent(TAG, 1));
		conn.close();
		await vi.advanceTimersByTimeAsync(5000);
		expect(appendSizes(ws)).toEqual([960]);
		expect(vi.getTimerCount()).toBe(0);
	});
});
