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
 * Tests for AgentProxy (the /agent voice-agent relay).
 *
 * Covers:
 * - dials the customer endpoint and queues outbound messages until it opens
 * - forwards participant audio: start announcement + decoded PCM media per source
 * - never feeds the agent's own source back to the customer
 * - return path: customer PCM is encoded, DTX frames dropped, voice frames emitted with talk
 *   boundaries, tagged with the source name from the bridge's `sources` event
 * - clear (barge-in) empties the pacer queue
 * - mark is echoed back after the audio ahead of it is released
 * - endpoint failure closes the bridge socket (session retry via the bridge's reconnect)
 * - audio/opus: no transcoding in either direction; the agent's 20 ms packets carry a decoded audio level
 * - speakers: the bridge's speaker order is passed on; the dominant fan-in forwards only the first source's audio
 * - mix: every source is decoded and summed into one stream on the tag `mix`; `info.mix` and `speakers.mixed`
 * - chat: the room's messages go to the agent as `chat` events, and the agent's `chat` events are written to the room,
 *   within the limits, in order, and never in a log line
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AgentProxy, CLOSE_CODE_AGENT_ENDED, CLOSE_CODE_ENDPOINT_UNREACHABLE } from '../../src/agentproxy';
import { DEFAULT_MIX_CONFIG, resolveMixConfig } from '../../src/agent/mixConfig';

class MockWebSocket {
	sent: string[] = [];
	closed = false;
	closeCode?: number;
	closeReason?: string;
	listeners = new Map<string, Array<(event: any) => void>>();

	send(data: string) {
		this.sent.push(data);
	}
	close(code?: number, reason?: string) {
		this.closed = true;
		this.closeCode = code;
		this.closeReason = reason;
		this.fire('close', {});
	}
	addEventListener(type: string, listener: (event: any) => void) {
		const list = this.listeners.get(type) ?? [];
		list.push(listener);
		this.listeners.set(type, list);
	}
	fire(type: string, event: any) {
		for (const listener of this.listeners.get(type) ?? []) {
			listener(event);
		}
	}
	receive(message: Record<string, unknown>) {
		this.fire('message', { data: JSON.stringify(message) });
	}
	sentJson(): any[] {
		return this.sent.map((s) => JSON.parse(s));
	}
}

/** A decoder that "decodes" any opus frame to a fixed PCM buffer, ready immediately. */
function mockDecoder() {
	return {
		ready: Promise.resolve(),
		decodeFrame: vi.fn(() => ({ audioData: new Uint8Array([1, 2, 3, 4]), samplesDecoded: 2, errors: [] })),
		conceal: vi.fn(),
		reset: vi.fn(),
		free: vi.fn(),
	};
}

/**
 * An encoder that emits one voice frame per encodeFrame call by default; tests can push
 * `nextInDtx` values to control the DTX flag per emitted frame.
 */
function mockEncoder() {
	const nextInDtx: boolean[] = [];
	return {
		ready: Promise.resolve(),
		nextInDtx,
		encodeFrame: vi.fn(() => [{ data: new Uint8Array([9, 9]), inDtx: nextInDtx.shift() ?? false }]),
		getFrameSize: vi.fn(() => 480),
		getFrameSizeBytes: vi.fn(() => 960),
		free: vi.fn(),
	};
}

function mockRuntime(decoder: any, encoder: any): any {
	return {
		logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
		config: { talkSilenceTimeoutMs: 350 },
		writeMetric: vi.fn(),
		createMetricBatcher: () => ({ increment: vi.fn(), flush: vi.fn() }),
		createOutboundWebSocket: vi.fn(),
		createOpusDecoder: vi.fn(() => decoder),
		createOpusEncoder: vi.fn(() => encoder),
		buildServerInfo: () => undefined,
	};
}

const OPUS_B64 = Buffer.from([0, 1, 2]).toString('base64');
const PCM_B64 = Buffer.from(new Uint8Array(960)).toString('base64');

describe('AgentProxy', () => {
	let bridgeWs: MockWebSocket;
	let endpointWs: MockWebSocket;
	let decoder: ReturnType<typeof mockDecoder>;
	let encoder: ReturnType<typeof mockEncoder>;
	let runtime: any;

	beforeEach(() => {
		vi.useRealTimers();
		bridgeWs = new MockWebSocket();
		endpointWs = new MockWebSocket();
		decoder = mockDecoder();
		encoder = mockEncoder();
		runtime = mockRuntime(decoder, encoder);
	});

	function createProxy(extra: Record<string, unknown> = {}) {
		const proxy = new AgentProxy(
			bridgeWs as any,
			{
				endpointUrl: 'wss://agents.example.com/session',
				createEndpointWebSocket: () => endpointWs as any,
				customParameters: { session: 's1' },
				paceLeadMs: 10_000, // effectively no pacing delay in tests unless stated otherwise
				fanIn: 'per-source', // what most tests here are about; the default has its own tests
				...extra,
			},
			runtime,
		);
		return proxy;
	}

	/** Flush microtasks (the endpoint connect and codec-ready continuations). */
	async function settle() {
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
	}

	it('reports active once the customer socket opens', async () => {
		const proxy = createProxy();
		const lifecycle: any[] = [];
		proxy.on('lifecycle', (e: any) => lifecycle.push(e));
		await settle();
		endpointWs.fire('open', {});

		expect(lifecycle).toEqual([ { state: 'active' } ]);
	});

	it('a refused dial reports failed and closes the bridge leg with the unreachable code', async () => {
		const proxy = createProxy();
		const lifecycle: any[] = [];
		proxy.on('lifecycle', (e: any) => lifecycle.push(e));
		proxy.on('error', () => undefined);
		await settle();

		endpointWs.fire('error', { message: 'Unexpected server response: 401' });
		endpointWs.fire('close', {});

		expect(lifecycle).toEqual([ { state: 'failed', reason: 'endpoint refused: HTTP 401', code: 'endpoint_unavailable' } ]);
		expect(bridgeWs.closeCode).toBe(CLOSE_CODE_ENDPOINT_UNREACHABLE);
		expect(bridgeWs.closeReason).toBe('endpoint refused: HTTP 401');
	});

	it('an unreachable endpoint reports failed with no detail of the error, which goes to the log', async () => {
		const proxy = createProxy();
		const lifecycle: any[] = [];
		const errors: string[] = [];
		proxy.on('lifecycle', (e: any) => lifecycle.push(e));
		proxy.on('error', (message: string) => errors.push(message));
		await settle();

		endpointWs.fire('error', { message: 'connect ECONNREFUSED 127.0.0.1:9094' });

		expect(lifecycle).toEqual([ { state: 'failed', reason: 'endpoint unreachable', code: 'endpoint_unavailable' } ]);
		expect(bridgeWs.closeCode).toBe(CLOSE_CODE_ENDPOINT_UNREACHABLE);
		expect(bridgeWs.closeReason).toBe('endpoint unreachable');
		// What the host logs: the proxy's own line, and the session's error event.
		expect(runtime.logger.error).toHaveBeenCalledWith('agent: endpoint WebSocket error: connect ECONNREFUSED 127.0.0.1:9094');
		expect(errors).toEqual([ 'connect ECONNREFUSED 127.0.0.1:9094' ]);
	});

	it('a dial past its deadline fails as any unreachable endpoint does', async () => {
		const proxy = createProxy();
		const lifecycle: any[] = [];
		proxy.on('lifecycle', (e: any) => lifecycle.push(e));
		proxy.on('error', () => undefined);
		await settle();

		// What `ws` does when the pending socket is terminated at the deadline (endpointSocket.test.ts): an error, then the close.
		endpointWs.fire('error', { message: 'WebSocket was closed before the connection was established' });
		endpointWs.fire('close', { code: 1006, reason: '', wasClean: false });

		expect(lifecycle).toEqual([ { state: 'failed', reason: 'endpoint unreachable', code: 'endpoint_unavailable' } ]);
		expect(bridgeWs.closeCode).toBe(CLOSE_CODE_ENDPOINT_UNREACHABLE);
		expect(bridgeWs.closeReason).toBe('endpoint unreachable');
		expect(runtime.logger.error).toHaveBeenCalledWith('agent: endpoint WebSocket error: WebSocket was closed before the connection was established');
	});

	it('an endpoint socket that cannot be created fails the dial the same way, and the cause is logged', async () => {
		const proxy = createProxy({
			createEndpointWebSocket: () => {
				throw new Error('getaddrinfo ENOTFOUND bot.internal.example');
			},
		});
		const lifecycle: any[] = [];
		proxy.on('lifecycle', (e: any) => lifecycle.push(e));
		proxy.on('error', () => undefined);
		await settle();

		expect(lifecycle).toEqual([ { state: 'failed', reason: 'endpoint unreachable', code: 'endpoint_unavailable' } ]);
		expect(bridgeWs.closeReason).toBe('endpoint unreachable');
		expect(runtime.logger.error).toHaveBeenCalledWith('agent: failed to open endpoint WebSocket: getaddrinfo ENOTFOUND bot.internal.example');
	});

	it('a mid-session endpoint loss closes normally so the bridge may redial', async () => {
		const proxy = createProxy();
		const lifecycle: any[] = [];
		proxy.on('lifecycle', (e: any) => lifecycle.push(e));
		proxy.on('error', () => undefined);
		await settle();
		endpointWs.fire('open', {});

		endpointWs.fire('error', { message: 'read ECONNRESET' });

		expect(lifecycle).toEqual([ { state: 'active' } ]);
		expect(bridgeWs.closed).toBe(true);
		expect(bridgeWs.closeCode).toBeUndefined();
	});

	it('end from the agent closes both legs, the bridge leg with the agent-ended code', async () => {
		const proxy = createProxy();
		const lifecycle: any[] = [];
		proxy.on('lifecycle', (e: any) => lifecycle.push(e));
		await settle();
		endpointWs.fire('open', {});
		await settle();
		const closed = vi.fn();
		proxy.on('closed', closed);

		endpointWs.receive({ event: 'end' });

		expect(lifecycle).toEqual([ { state: 'active' }, { state: 'ended', reason: 'agent ended' } ]);

		expect(endpointWs.closed).toBe(true);
		expect(bridgeWs.closed).toBe(true);
		expect(bridgeWs.closeCode).toBe(CLOSE_CODE_AGENT_ENDED);
		expect(closed).toHaveBeenCalledTimes(1);
	});

	it('the bridge leg closing on its own closes the agent leg and reports closed once', async () => {
		const proxy = createProxy();
		await settle();
		endpointWs.fire('open', {});
		await settle();
		const closed = vi.fn();
		proxy.on('closed', closed);

		bridgeWs.fire('close', {});

		expect(endpointWs.closed).toBe(true);
		expect(closed).toHaveBeenCalledTimes(1);
	});

	describe('close logging', () => {
		const lines = (level: 'info' | 'warn') =>
			runtime.logger[level].mock.calls.map((c: unknown[]) => String(c[0])).filter((line: string) => /WebSocket closed/.test(line));

		async function connected() {
			const proxy = createProxy();
			proxy.on('error', () => undefined);
			await settle();
			endpointWs.fire('open', {});
			await settle();
			return proxy;
		}

		it('logs the code and reason when the endpoint closes mid-session, and closes the bridge leg', async () => {
			await connected();

			endpointWs.fire('close', { code: 1006, reason: '', wasClean: false });

			expect(lines('warn')).toEqual([ 'agent: endpoint WebSocket closed: code=1006 reason="" wasClean=false' ]);
			expect(bridgeWs.closed).toBe(true);
			expect(lines('info')).toEqual([]); // the bridge leg's close is the proxy's own
		});

		it('quotes the reason of the endpoint, so it cannot split the line', async () => {
			await connected();

			endpointWs.fire('close', { code: 1012, reason: 'replaced\nERROR fake line', wasClean: true });

			expect(lines('warn')).toEqual([ 'agent: endpoint WebSocket closed: code=1012 reason="replaced\\nERROR fake line" wasClean=true' ]);
		});

		it('logs a close event without a code', async () => {
			await connected();

			endpointWs.fire('close', {});

			expect(lines('warn')).toEqual([ 'agent: endpoint WebSocket closed: code=none reason="" wasClean=unknown' ]);
		});

		it('logs the code and reason when the bridge closes, and not the close of the endpoint that follows', async () => {
			await connected();

			bridgeWs.fire('close', { code: 1001, reason: 'closing', wasClean: true });

			expect(lines('info')).toEqual([ 'agent: bridge WebSocket closed: code=1001 reason="closing" wasClean=true' ]);
			expect(endpointWs.closed).toBe(true);
			expect(lines('warn')).toEqual([]);
		});

		it('logs neither close after the agent sent end', async () => {
			await connected();

			endpointWs.receive({ event: 'end' });

			expect(bridgeWs.closeCode).toBe(CLOSE_CODE_AGENT_ENDED);
			expect(lines('warn')).toEqual([]);
			expect(lines('info')).toEqual([]);
		});

		it('logs no close line after an error on the endpoint socket, which is logged itself', async () => {
			await connected();

			endpointWs.fire('error', { message: 'Max payload size exceeded' });
			endpointWs.fire('close', { code: 1009, reason: '', wasClean: false });

			expect(runtime.logger.error).toHaveBeenCalledWith('agent: endpoint WebSocket error: Max payload size exceeded');
			expect(lines('warn')).toEqual([]);
			expect(lines('info')).toEqual([]);
		});

		it('logs no close line for an endpoint that closed before the handshake completed', async () => {
			createProxy().on('error', () => undefined);
			await settle();

			endpointWs.fire('close', { code: 1006, reason: '', wasClean: false });

			expect(bridgeWs.closeCode).toBe(CLOSE_CODE_ENDPOINT_UNREACHABLE);
			expect(lines('warn')).toEqual([]);
		});
	});

	describe('a session that closes itself', () => {
		/** What `ws` does to a client closed during its handshake: an error, then the close. */
		function abortedHandshake() {
			endpointWs.fire('error', { message: 'WebSocket was closed before the connection was established' });
			endpointWs.fire('close', { code: 1006, reason: '', wasClean: false });
		}

		function observed() {
			const proxy = createProxy();
			const lifecycle: any[] = [];
			const errors: string[] = [];
			proxy.on('lifecycle', (e: any) => lifecycle.push(e));
			proxy.on('error', (message: string) => errors.push(message));
			return { proxy, lifecycle, errors };
		}

		it('reports no failed dial when the bridge leg closes while the dial is pending', async () => {
			const { lifecycle, errors } = observed();
			await settle();

			bridgeWs.fire('close', {});
			abortedHandshake();

			expect(endpointWs.closed).toBe(true);
			expect(lifecycle).toEqual([]);
			expect(errors).toEqual([]);
			expect(runtime.logger.error).not.toHaveBeenCalled();
		});

		it('reports no failed dial when it is closed while the dial is pending (a shutdown)', async () => {
			const { proxy, lifecycle, errors } = observed();
			const closed = vi.fn();
			proxy.on('closed', closed);
			await settle();

			proxy.close();
			abortedHandshake();

			expect(bridgeWs.closed).toBe(true);
			expect(bridgeWs.closeCode).toBeUndefined(); // not the terminal 4002: the bridge may redial
			expect(lifecycle).toEqual([]);
			expect(errors).toEqual([]);
			expect(runtime.logger.error).not.toHaveBeenCalled();
			expect(closed).toHaveBeenCalledTimes(1);
		});

		it('only notes at debug an error of the endpoint socket that follows the close of a connected session', async () => {
			const { lifecycle, errors } = observed();
			await settle();
			endpointWs.fire('open', {});
			await settle();

			bridgeWs.fire('close', {});
			endpointWs.fire('error', { message: 'read ECONNRESET' });

			expect(lifecycle).toEqual([ { state: 'active' } ]);
			expect(errors).toEqual([]);
			expect(runtime.logger.error).not.toHaveBeenCalled();
			expect(runtime.logger.debug).toHaveBeenCalledWith('agent: endpoint WebSocket error after close: read ECONNRESET');
		});

		it('still fails a dial the endpoint itself ended before the handshake completed', async () => {
			const { lifecycle, errors } = observed();
			await settle();

			endpointWs.fire('close', { code: 1006, reason: '', wasClean: false });

			expect(lifecycle).toEqual([ { state: 'failed', reason: 'endpoint unreachable', code: 'endpoint_unavailable' } ]);
			expect(errors).toEqual([ 'endpoint closed before the handshake completed' ]);
			expect(bridgeWs.closeCode).toBe(CLOSE_CODE_ENDPOINT_UNREACHABLE);
		});
	});

	it('reports a session over once: an end after a failed dial, or a second end, changes nothing', async () => {
		const proxy = createProxy();
		const lifecycle: any[] = [];
		proxy.on('lifecycle', (e: any) => lifecycle.push(e));
		proxy.on('error', () => undefined);
		await settle();
		endpointWs.fire('error', { message: 'Unexpected server response: 401' });
		// `ws` still delivers messages while closing.
		endpointWs.receive({ event: 'end' });
		endpointWs.receive({ event: 'end' });
		await settle();

		expect(lifecycle).toEqual([ { state: 'failed', reason: 'endpoint refused: HTTP 401', code: 'endpoint_unavailable' } ]);
	});

	it('reports ended once for repeated ends', async () => {
		const proxy = createProxy();
		const lifecycle: any[] = [];
		proxy.on('lifecycle', (e: any) => lifecycle.push(e));
		await settle();
		endpointWs.fire('open', {});
		endpointWs.receive({ event: 'end' });
		endpointWs.receive({ event: 'end' });
		await settle();

		expect(lifecycle).toEqual([ { state: 'active' }, { state: 'ended', reason: 'agent ended' } ]);
		expect(bridgeWs.closeCode).toBe(CLOSE_CODE_AGENT_ENDED);
	});

	it('a decoder that fails to initialise ends the stream for the customer and drops its media, saying so once', async () => {
		decoder.ready = Promise.reject(new Error('no codec'));
		runtime = mockRuntime(decoder, encoder);
		createProxy();
		await settle();
		endpointWs.fire('open', {});
		bridgeWs.receive({ event: 'sources', exports: ['u1-a0'], requests: ['agent1-a0'] });
		bridgeWs.receive({ event: 'media', media: { tag: 'u1-a0', chunk: 0, timestamp: 100, payload: OPUS_B64 } });
		await settle();
		bridgeWs.receive({ event: 'media', media: { tag: 'u1-a0', chunk: 1, timestamp: 1060, payload: OPUS_B64 } });
		bridgeWs.receive({ event: 'media', media: { tag: 'u1-a0', chunk: 2, timestamp: 2020, payload: OPUS_B64 } });
		await settle();

		const events = endpointWs.sentJson().map((m) => m.event);
		expect(events).toContain('start');
		expect(events).toContain('stop');
		expect(events).not.toContain('media');
		expect(endpointWs.sentJson().find((m) => m.event === 'stop').stop.tag).toBe('u1-a0');
		expect(runtime.writeMetric).toHaveBeenCalledWith(expect.objectContaining({ name: 'agent_decoder_failure' }));
		expect(runtime.logger.warn.mock.calls.filter((c: string[]) => /decoder failed/.test(c[0]))).toHaveLength(1);
	});

	it('keeps control messages while the customer socket is pending, dropping the oldest media instead', async () => {
		createProxy();
		await settle();
		bridgeWs.receive({ event: 'sources', exports: ['u1-a0', 'u2-a0'], requests: ['agent1-a0'] });
		// Fills the shared queue with one source's media (plus info and its start), then a second source arrives.
		for (let chunk = 0; chunk < 1000; chunk++) {
			bridgeWs.receive({ event: 'media', media: { tag: 'u1-a0', chunk, timestamp: 100 + chunk * 960, payload: OPUS_B64 } });
		}
		bridgeWs.receive({ event: 'media', media: { tag: 'u2-a0', chunk: 0, timestamp: 100, payload: OPUS_B64 } });
		bridgeWs.receive({ event: 'speakers', speakers: ['u2-a0', 'u1-a0'], silence: false });
		endpointWs.fire('open', {});
		await settle();

		const messages = endpointWs.sentJson();
		expect(messages.filter((m) => m.event === 'start').map((m) => m.start.tag)).toEqual(['u1-a0', 'u2-a0']);
		expect(messages.some((m) => m.event === 'speakers')).toBe(true);
		expect(messages.filter((m) => m.event === 'media').length).toBeLessThan(1001);
		expect(runtime.writeMetric).toHaveBeenCalledWith(expect.objectContaining({ name: 'agent_media_dropped' }));
	});

	it('queues only the latest speakers while the customer socket is pending', async () => {
		createProxy();
		await settle();
		bridgeWs.receive({ event: 'sources', exports: ['u1-a0', 'u2-a0'], requests: ['agent1-a0'] });
		for (let i = 0; i < 1500; i++) {
			bridgeWs.receive({ event: 'speakers', speakers: i % 2 ? ['u2-a0', 'u1-a0'] : ['u1-a0', 'u2-a0'], silence: false });
		}
		bridgeWs.receive({ event: 'media', media: { tag: 'u1-a0', chunk: 0, timestamp: 100, payload: OPUS_B64 } });
		await settle();
		endpointWs.fire('open', {});

		const messages = endpointWs.sentJson();
		expect(messages.map((m) => m.event)).toEqual(['info', 'speakers', 'start', 'media']);
		expect(messages[1].speakers).toEqual(['u2-a0', 'u1-a0']);
		const sequence = messages.map((m) => m.sequenceNumber);
		expect(sequence).toEqual([...sequence].sort((a, b) => a - b));
	});

	it('dials the endpoint and flushes queued messages once it opens', async () => {
		createProxy();
		await settle();
		bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
		bridgeWs.receive({ event: 'media', media: { tag: 'user1-a0', chunk: 0, timestamp: 100, payload: OPUS_B64 } });
		await settle();
		// Nothing sent yet: the endpoint socket has not opened.
		expect(endpointWs.sent.length).toBe(0);

		endpointWs.fire('open', {});
		const events = endpointWs.sentJson().map((m) => m.event);
		// info + per-source start + the media for it, in order.
		expect(events).toEqual(['info', 'start', 'media']);
		// The endpoint URL's path and query may carry the customer's credentials: logged by host only.
		expect(runtime.logger.info).toHaveBeenCalledWith('agent: connected to endpoint agents.example.com');
	});

	it('announces each source with the agent PCM format and forwards decoded media', async () => {
		createProxy();
		await settle();
		endpointWs.fire('open', {});
		await settle();
		bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
		bridgeWs.receive({ event: 'media', media: { tag: 'user1-a0', chunk: 0, timestamp: 100, payload: OPUS_B64 } });
		bridgeWs.receive({ event: 'media', media: { tag: 'user1-a0', chunk: 1, timestamp: 1060, payload: OPUS_B64 } });
		await settle();

		const messages = endpointWs.sentJson();
		const start = messages.find((m) => m.event === 'start');
		expect(start.start.tag).toBe('user1-a0');
		expect(start.start.mediaFormat).toEqual({ encoding: 'audio/l16', sampleRate: 24000, channels: 1 });
		expect(start.start.customParameters).toEqual({ session: 's1' });

		const media = messages.filter((m) => m.event === 'media');
		expect(media.length).toBe(2);
		expect(media[0].media.tag).toBe('user1-a0');
		expect(media[0].media.chunk).toBe(0);
		expect(media[1].media.chunk).toBe(1);
		expect(media[1].media.timestamp).toBe(1060);
		expect(Buffer.from(media[0].media.payload, 'base64')).toEqual(Buffer.from([1, 2, 3, 4]));
	});

	it('passes on the source timestamp when the bridge sends it as a decimal string', async () => {
		createProxy();
		await settle();
		endpointWs.fire('open', {});
		await settle();
		bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
		// As the bridge writes them: "chunk":"31456","timestamp":"268460".
		bridgeWs.receive({ event: 'media', media: { tag: 'user1-a0', chunk: '31456', timestamp: '268460', payload: OPUS_B64 } });
		await settle();
		bridgeWs.receive({ event: 'media', media: { tag: 'user1-a0', chunk: '31457', timestamp: '269420', payload: OPUS_B64 } });
		await settle();

		const media = endpointWs.sentJson().filter((m) => m.event === 'media');
		expect(media.map((m) => m.media.timestamp)).toEqual([268460, 269420]);
	});

	it('keeps the last source timestamp for a packet whose timestamp is not an integer', async () => {
		createProxy();
		await settle();
		endpointWs.fire('open', {});
		await settle();
		bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
		bridgeWs.receive({ event: 'media', media: { tag: 'user1-a0', chunk: '31456', timestamp: '268460', payload: OPUS_B64 } });
		await settle();
		bridgeWs.receive({ event: 'media', media: { tag: 'user1-a0', chunk: '31457', timestamp: 'abc', payload: OPUS_B64 } });
		await settle();

		const media = endpointWs.sentJson().filter((m) => m.event === 'media');
		expect(media.map((m) => m.media.timestamp)).toEqual([268460, 268460]);
	});

	it('does not forward the agent\'s own source back to the customer', async () => {
		createProxy();
		await settle();
		endpointWs.fire('open', {});
		bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
		bridgeWs.receive({ event: 'media', media: { tag: 'agent1-a0', chunk: 0, timestamp: 100, payload: OPUS_B64 } });
		await settle();
		const events = endpointWs.sentJson().map((m) => m.event);
		// The pipe works (info arrived) but the agent's own audio was not looped back.
		expect(events).toContain('info');
		expect(events).not.toContain('media');
	});

	it('carries the encoder audio level and vad on voice frames', async () => {
		const proxy = createProxy();
		const frames: any[] = [];
		proxy.on('audioFrame', (data: any) => frames.push(data));
		encoder.encodeFrame.mockImplementation(() => [{ data: new Uint8Array([9, 9]), inDtx: false, audioLevel: 42 }]);
		await settle();
		bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
		endpointWs.fire('open', {});
		await settle();

		endpointWs.receive({ event: 'media', media: { payload: PCM_B64 } });
		await settle();

		expect(frames.length).toBe(1);
		expect(frames[0].audioLevel).toBe(42);
		expect(frames[0].vad).toBe(true);
	});

	it('paces the return path: the lead at once, then one frame per 20 ms, each with its level', async () => {
		vi.useFakeTimers();
		try {
			const proxy = createProxy({ paceLeadMs: 20 });
			const frames: any[] = [];
			proxy.on('audioFrame', (data: any) => frames.push(data));
			let level = 0;
			encoder.encodeFrame.mockImplementation(() => [{ data: new Uint8Array([9, 9]), inDtx: false, audioLevel: 40 + level++ }]);
			await settle();
			bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
			endpointWs.fire('open', {});
			await settle();

			// A 200 ms answer arrives in one go: only the lead (one frame) goes out, the rest at real time.
			for (let i = 0; i < 10; i++) endpointWs.receive({ event: 'media', media: { payload: PCM_B64 } });
			await settle();
			expect(frames.length).toBe(1);
			await vi.advanceTimersByTimeAsync(20 * 4);
			expect(frames.length).toBe(5);
			await vi.advanceTimersByTimeAsync(1000);
			expect(frames.length).toBe(10);
			expect(frames.map((f) => f.audioLevel)).toEqual([40, 41, 42, 43, 44, 45, 46, 47, 48, 49]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('stamps agent speech that arrives late contiguously, and a pause the agent sent as a gap', async () => {
		vi.useFakeTimers();
		try {
			const proxy = createProxy({ paceLeadMs: 20 });
			const frames: any[] = [];
			proxy.on('audioFrame', (data: any) => frames.push(data));
			const dtx: boolean[] = [];
			encoder.encodeFrame.mockImplementation(() => [{ data: new Uint8Array([9, 9]), inDtx: dtx.shift() ?? false, audioLevel: 40 }]);
			await settle();
			bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
			endpointWs.fire('open', {});
			await settle();

			endpointWs.receive({ event: 'media', media: { payload: PCM_B64 } });
			await vi.advanceTimersByTimeAsync(170); // the next 20 ms of the same speech is 150 ms late
			endpointWs.receive({ event: 'media', media: { payload: PCM_B64 } });
			await vi.advanceTimersByTimeAsync(20);
			expect(frames.length).toBe(2);
			expect(frames[1].timestamp - frames[0].timestamp).toBe(960);

			dtx.push(true); // silence from the agent, dropped; what follows it is after a pause
			endpointWs.receive({ event: 'media', media: { payload: PCM_B64 } });
			await vi.advanceTimersByTimeAsync(150);
			endpointWs.receive({ event: 'media', media: { payload: PCM_B64 } });
			await vi.advanceTimersByTimeAsync(20);
			expect(frames.length).toBe(3);
			expect(frames[2].timestamp - frames[1].timestamp).toBeGreaterThan(960 + 100 * 48);
		} finally {
			vi.useRealTimers();
		}
	});

	it('starts after a gap what the agent says after a barge-in, however soon it comes', async () => {
		vi.useFakeTimers();
		try {
			const proxy = createProxy({ paceLeadMs: 20 });
			const frames: any[] = [];
			proxy.on('audioFrame', (data: any) => frames.push(data));
			encoder.encodeFrame.mockImplementation(() => [{ data: new Uint8Array([9, 9]), inDtx: false, audioLevel: 40 }]);
			await settle();
			bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
			endpointWs.fire('open', {});
			await settle();

			endpointWs.receive({ event: 'media', media: { payload: PCM_B64 } });
			await vi.advanceTimersByTimeAsync(20);
			endpointWs.receive({ event: 'clear' });
			await vi.advanceTimersByTimeAsync(150);
			endpointWs.receive({ event: 'media', media: { payload: PCM_B64 } }); // a new answer, not the old one late
			await vi.advanceTimersByTimeAsync(20);
			expect(frames.length).toBe(2);
			expect(frames[1].timestamp - frames[0].timestamp).toBeGreaterThan(960 + 100 * 48);
		} finally {
			vi.useRealTimers();
		}
	});

	it('starts a new talk after a gap for a frame that comes once the talk has ended, and after audio lost to the encoder', async () => {
		vi.useFakeTimers();
		try {
			const proxy = createProxy({ paceLeadMs: 20 });
			const frames: any[] = [];
			const starts: any[] = [];
			proxy.on('audioFrame', (data: any) => frames.push(data));
			proxy.on('talkStart', (data: any) => starts.push(data));
			const voice = () => [{ data: new Uint8Array([9, 9]), inDtx: false, audioLevel: 40 }];
			encoder.encodeFrame.mockImplementation(voice);
			await settle();
			bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
			endpointWs.fire('open', {});
			await settle();
			const send = () => endpointWs.receive({ event: 'media', media: { payload: PCM_B64 } });

			// The talk timeout (350 ms) is shorter than the late tolerance (500 ms).
			send();
			await vi.advanceTimersByTimeAsync(420);
			send();
			await vi.advanceTimersByTimeAsync(20);
			expect(starts.length).toBe(2);
			expect(frames[1].timestamp - frames[0].timestamp).toBeGreaterThan(960 + 300 * 48);

			// A frame the encoder lost, then one 150 ms late: it does not continue what came before the loss.
			encoder.encodeFrame.mockImplementation(() => {
				throw new Error('encode failed');
			});
			send();
			encoder.encodeFrame.mockImplementation(voice);
			await vi.advanceTimersByTimeAsync(150);
			send();
			await vi.advanceTimersByTimeAsync(20);
			expect(frames.length).toBe(3);
			expect(frames[2].timestamp - frames[1].timestamp).toBeGreaterThan(960 + 100 * 48);
		} finally {
			vi.useRealTimers();
		}
	});

	it('encodes customer audio and emits it with talk boundaries on the agent tag', async () => {
		const proxy = createProxy();
		const frames: any[] = [];
		const talks: string[] = [];
		proxy.on('audioFrame', (data: any) => frames.push(data));
		proxy.on('talkStart', () => talks.push('start'));
		proxy.on('talkStop', () => talks.push('stop'));

		endpointWs.fire('open', {});
		await settle();
		bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
		endpointWs.receive({ event: 'media', media: { payload: PCM_B64 } });
		await settle();

		expect(encoder.encodeFrame).toHaveBeenCalledTimes(1);
		expect(frames.length).toBe(1);
		expect(frames[0].tag).toBe('agent1-a0');
		expect(typeof frames[0].chunk).toBe('number');
		expect(typeof frames[0].timestamp).toBe('number');
		expect(talks).toEqual(['start']);
	});

	it('drops DTX (silence) frames from the return path', async () => {
		const proxy = createProxy();
		const frames: any[] = [];
		proxy.on('audioFrame', (data: any) => frames.push(data));

		endpointWs.fire('open', {});
		await settle();
		bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
		encoder.nextInDtx.push(true);
		endpointWs.receive({ event: 'media', media: { payload: PCM_B64 } });
		endpointWs.receive({ event: 'media', media: { payload: PCM_B64 } });
		await settle();

		expect(encoder.encodeFrame).toHaveBeenCalledTimes(2);
		expect(frames.length).toBe(1);
	});

	describe('audio/opus', () => {
		// TOC bytes (RFC 6716 §3.1): CELT FB 20 ms (config 31), SILK WB 60 ms (config 11), both one frame (code 0).
		const OPUS_20MS = Buffer.from([0xf8, 1, 2, 3]);
		const OPUS_60MS = Buffer.from([0x58, 1, 2, 3]);

		async function openOpusProxy() {
			const proxy = createProxy({ encoding: 'audio/opus' });
			await settle();
			endpointWs.fire('open', {});
			bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
			await settle();
			return proxy;
		}

		it('announces Opus in info and start and transcodes nothing on the way to the agent', async () => {
			await openOpusProxy();
			bridgeWs.receive({ event: 'media', media: { tag: 'user1-a0', chunk: 7012, timestamp: 336000, payload: OPUS_B64 } });
			await settle();

			const messages = endpointWs.sentJson();
			const opusFormat = { encoding: 'audio/opus', sampleRate: 48000, channels: 1 };
			expect(messages.find((m) => m.event === 'info').mediaFormat).toEqual(opusFormat);
			expect(messages.find((m) => m.event === 'start').start.mediaFormat).toEqual(opusFormat);
			expect(messages.find((m) => m.event === 'media').media).toEqual({ tag: 'user1-a0', chunk: 7012, timestamp: 336000, payload: OPUS_B64 });
			expect(runtime.createOpusEncoder).not.toHaveBeenCalled();
			// Only the agent's level decoder; participant packets are never decoded.
			expect(runtime.createOpusDecoder).toHaveBeenCalledTimes(1);
			expect(decoder.decodeFrame).not.toHaveBeenCalled();
		});

		it('returns the agent\'s 20 ms packets unchanged, with an audio level', async () => {
			const proxy = await openOpusProxy();
			const frames: any[] = [];
			proxy.on('audioFrame', (data: any) => frames.push(data));

			endpointWs.receive({ event: 'media', media: { payload: OPUS_20MS.toString('base64') } });
			await settle();

			expect(frames.length).toBe(1);
			expect(frames[0].tag).toBe('agent1-a0');
			expect(Buffer.from(frames[0].payload, 'base64')).toEqual(OPUS_20MS);
			expect(frames[0].audioLevel).toBeGreaterThanOrEqual(0);
			expect(frames[0].audioLevel).toBeLessThanOrEqual(127);
			expect(frames[0].vad).toBe(true);
		});

		it('drops DTX packets and packets that decode to silence', async () => {
			const proxy = await openOpusProxy();
			const frames: any[] = [];
			proxy.on('audioFrame', (data: any) => frames.push(data));
			decoder.decodeFrame.mockImplementation(() => ({ audioData: new Uint8Array(960), samplesDecoded: 480, errors: [] }));

			endpointWs.receive({ event: 'media', media: { payload: Buffer.from([0xf8]).toString('base64') } });
			endpointWs.receive({ event: 'media', media: { payload: OPUS_20MS.toString('base64') } });
			await settle();

			expect(frames.length).toBe(0);
			expect(bridgeWs.closed).toBe(false);
		});

		it('stamps a late packet of the same speech contiguously, and a packet after a DTX packet as a gap', async () => {
			vi.useFakeTimers(); // before the proxy exists: its timestamper takes the clock at construction
			try {
				const proxy = await openOpusProxy();
				const frames: any[] = [];
				proxy.on('audioFrame', (data: any) => frames.push(data));
				const send = (packet: Buffer) => endpointWs.receive({ event: 'media', media: { payload: packet.toString('base64') } });
				send(OPUS_20MS);
				await vi.advanceTimersByTimeAsync(170);
				send(OPUS_20MS);
				await vi.advanceTimersByTimeAsync(20);
				expect(frames.length).toBe(2);
				expect(frames[1].timestamp - frames[0].timestamp).toBe(960);

				expect(runtime.logger.info).not.toHaveBeenCalledWith(expect.stringMatching(/came late within a talk/));

				send(Buffer.from([0xf8])); // DTX: the agent paused
				await vi.advanceTimersByTimeAsync(150);
				send(OPUS_20MS);
				await vi.advanceTimersByTimeAsync(20);
				expect(frames.length).toBe(3);
				expect(frames[2].timestamp - frames[1].timestamp).toBeGreaterThan(960 + 100 * 48);

				// The one frame taken as late is counted, and said when the session ends.
				bridgeWs.fire('close', { code: 1000, reason: '', wasClean: true });
				expect(runtime.logger.info).toHaveBeenCalledWith(expect.stringMatching(/1 frame\(s\) of agent audio came late within a talk, 150 ms in total/));
			} finally {
				vi.useRealTimers();
			}
		});

		it('forwards a participant packet whose chunk and timestamp are decimal strings, as numbers', async () => {
			await openOpusProxy();
			// As the bridge writes them: "chunk":"31456","timestamp":"268460".
			bridgeWs.receive({ event: 'media', media: { tag: 'user1-a0', chunk: '31456', timestamp: '268460', payload: OPUS_B64 } });
			await settle();

			const media = endpointWs.sentJson().filter((m) => m.event === 'media');
			expect(media.map((m) => m.media)).toEqual([{ tag: 'user1-a0', chunk: 31456, timestamp: 268460, payload: OPUS_B64 }]);
		});

		it('forwards no participant packet whose chunk or timestamp is not a whole number', async () => {
			await openOpusProxy();
			bridgeWs.receive({ event: 'media', media: { tag: 'user1-a0', chunk: 'abc', timestamp: '268460', payload: OPUS_B64 } });
			bridgeWs.receive({ event: 'media', media: { tag: 'user1-a0', chunk: '31456', timestamp: '', payload: OPUS_B64 } });
			await settle();

			// Nothing for the source: no media, and no start that announces it either.
			expect(endpointWs.sentJson().filter((m) => m.event === 'media' || m.event === 'start')).toEqual([]);
		});

		describe('chunk numbering towards the agent', () => {
			const bridgeMedia = (chunk: string, timestamp: string) => ({ event: 'media', media: { tag: 'user1-a0', chunk, timestamp, payload: OPUS_B64 } });
			const bridgeStart = { event: 'start', start: { tag: 'user1-a0', mediaFormat: { encoding: 'opus', sampleRate: 48000, channels: 2 } } };
			const sentChunks = () => endpointWs.sentJson().filter((m) => m.event === 'media').map((m) => m.media.chunk);

			it('keeps the bridge numbering, with its gaps and its late packets', async () => {
				await openOpusProxy();
				// The bridge announces a source before its first packet: that start changes nothing.
				bridgeWs.receive(bridgeStart);
				for (const chunk of ['70000', '70002', '70001']) bridgeWs.receive(bridgeMedia(chunk, '268460'));
				await settle();

				expect(sentChunks()).toEqual([70000, 70002, 70001]);
			});

			it('continues after the highest chunk when the bridge numbering starts again', async () => {
				await openOpusProxy();
				bridgeWs.receive(bridgeStart);
				bridgeWs.receive(bridgeMedia('70000', '268460'));
				bridgeWs.receive(bridgeMedia('70001', '269420'));
				// A new stream state in the bridge: the numbering starts again, here below the old numbers.
				bridgeWs.receive(bridgeStart);
				bridgeWs.receive(bridgeMedia('4464', '270380'));
				// A gap in the new numbering is still a gap for the agent.
				bridgeWs.receive(bridgeMedia('4466', '272300'));
				await settle();

				expect(sentChunks()).toEqual([70000, 70001, 70002, 70004]);
				// One customer-leg start for the source: the restart is not announced again.
				expect(endpointWs.sentJson().filter((m) => m.event === 'start').length).toBe(1);
			});

			it('continues across more than one start', async () => {
				await openOpusProxy();
				bridgeWs.receive(bridgeMedia('70000', '268460'));
				bridgeWs.receive(bridgeStart);
				bridgeWs.receive(bridgeMedia('4464', '269420'));
				bridgeWs.receive(bridgeStart);
				bridgeWs.receive(bridgeMedia('10', '270380'));
				await settle();

				expect(sentChunks()).toEqual([70000, 70001, 70002]);
			});

			it('continues after the highest chunk, not after a late packet', async () => {
				await openOpusProxy();
				for (const chunk of ['70000', '70002', '70001']) bridgeWs.receive(bridgeMedia(chunk, '268460'));
				bridgeWs.receive(bridgeStart);
				bridgeWs.receive(bridgeMedia('4464', '269420'));
				await settle();

				expect(sentChunks()).toEqual([70000, 70002, 70001, 70003]);
			});

			// A start event that never arrived must not send the customer's numbering back.
			it('continues when the numbering starts again with no start event, and says so once', async () => {
				await openOpusProxy();
				bridgeWs.receive(bridgeMedia('70000', '268460'));
				// Far below the last chunk: a new numbering.
				bridgeWs.receive(bridgeMedia('4464', '269420'));
				bridgeWs.receive(bridgeMedia('4466', '270380'));
				// And once more.
				bridgeWs.receive(bridgeMedia('20', '271340'));
				await settle();

				// The gap in the second numbering (4465) stays a gap.
				expect(sentChunks()).toEqual([70000, 70001, 70003, 70004]);
				const warnings = runtime.logger.warn.mock.calls.filter(([message]: [string]) => String(message).includes('numbering started again'));
				expect(warnings.length).toBe(1);
			});

			it('also continues when the new numbering starts above the old one', async () => {
				await openOpusProxy();
				bridgeWs.receive(bridgeMedia('100', '268460'));
				bridgeWs.receive(bridgeStart);
				bridgeWs.receive(bridgeMedia('50000', '269420'));
				bridgeWs.receive(bridgeMedia('50001', '270380'));
				await settle();

				expect(sentChunks()).toEqual([100, 101, 102]);
			});
		});

		it('forwards no participant packet without the bridge\'s chunk and timestamp', async () => {
			await openOpusProxy();
			bridgeWs.receive({ event: 'media', media: { tag: 'user1-a0', payload: OPUS_B64 } });
			await settle();

			expect(endpointWs.sentJson().filter((m) => m.event === 'media')).toEqual([]);
		});

		const violations: Array<[string, () => void, string]> = [
			['a packet that is not 20 ms', () => undefined, OPUS_60MS.toString('base64')],
			['an oversized packet', () => undefined, Buffer.concat([Buffer.from([0xf8]), Buffer.alloc(1300, 7)]).toString('base64')],
			[
				'a packet that does not decode',
				() => decoder.decodeFrame.mockImplementation(() => ({ audioData: new Uint8Array(0), samplesDecoded: 0, errors: ['corrupt'] }) as any),
				OPUS_20MS.toString('base64'),
			],
		];
		for (const [what, arrange, payload] of violations) {
			it(`fails the session on ${what}, telling the agent why`, async () => {
				const proxy = await openOpusProxy();
				const lifecycle: any[] = [];
				proxy.on('lifecycle', (e: any) => lifecycle.push(e));
				arrange();

				endpointWs.receive({ event: 'media', media: { payload } });

				expect(lifecycle).toEqual([{ state: 'failed', reason: expect.stringMatching(/Opus packet/), code: 'protocol_violation' }]);
				expect(bridgeWs.closeCode).toBe(CLOSE_CODE_ENDPOINT_UNREACHABLE);
				expect(endpointWs.closeCode).toBe(1008);
				expect(endpointWs.closeReason).toBe(lifecycle[0].reason);
			});
		}

		it('frees the level decoder when the session closes before it is ready', async () => {
			let ready!: () => void;
			const slow = { ...mockDecoder(), ready: new Promise<void>((resolve) => (ready = resolve)) };
			runtime.createOpusDecoder.mockImplementation(() => slow);
			const proxy = createProxy({ encoding: 'audio/opus' });
			proxy.close();
			ready();
			await settle();

			expect(slow.free).toHaveBeenCalled();
		});

		it('stops queueing agent audio far ahead of real time', async () => {
			const proxy = new AgentProxy(
				bridgeWs as any,
				{ endpointUrl: 'wss://agents.example.com/session', createEndpointWebSocket: () => endpointWs as any, paceLeadMs: 20, encoding: 'audio/opus' },
				runtime,
			);
			await settle();
			endpointWs.fire('open', {});
			bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
			await settle();

			for (let i = 0; i < 3010; i++) {
				endpointWs.receive({ event: 'media', media: { payload: OPUS_20MS.toString('base64') } });
			}

			expect(runtime.logger.warn).toHaveBeenCalledWith(expect.stringMatching(/frames queued/));
			proxy.close();
		});
	});

	describe('speakers and fan-in', () => {
		const media = (tag: string, chunk: number) => ({ event: 'media', media: { tag, chunk, timestamp: 100 + chunk * 960, payload: OPUS_B64 } });
		const forwarded = () => endpointWs.sentJson().filter((m) => m.event === 'media').map((m) => `${m.media.tag}#${m.media.chunk}`);
		const started = () => endpointWs.sentJson().filter((m) => m.event === 'start').map((m) => m.start.tag);

		async function openProxy(extra: Record<string, unknown> = {}) {
			const proxy = createProxy(extra);
			await settle();
			endpointWs.fire('open', {});
			bridgeWs.receive({ event: 'sources', exports: ['u1-a0', 'u2-a0'], requests: ['agent1-a0'] });
			await settle();
			return proxy;
		}

		it('defaults to the mix, and to per-source for an Opus agent', async () => {
			vi.useFakeTimers();
			await openProxy({ fanIn: undefined });
			const info = endpointWs.sentJson().find((m) => m.event === 'info');
			expect(info.fanIn).toBe('mix');
			expect(info.mix).toEqual(DEFAULT_MIX_CONFIG);

			endpointWs = new MockWebSocket();
			await openProxy({ fanIn: undefined, encoding: 'audio/opus' });
			expect(endpointWs.sentJson().find((m) => m.event === 'info').fanIn).toBe('per-source');
		});

		it('per-source: announces the fan-in and passes the speaker order on without gating', async () => {
			await openProxy();
			bridgeWs.receive({ event: 'speakers', speakers: ['u2-a0', 'u1-a0'], silence: false });
			bridgeWs.receive(media('u1-a0', 0));
			bridgeWs.receive(media('u2-a0', 0));
			await settle();

			const messages = endpointWs.sentJson();
			expect(messages.find((m) => m.event === 'info').fanIn).toBe('per-source');
			expect(messages.find((m) => m.event === 'info').version).toBe('1.3');
			expect(messages.find((m) => m.event === 'info').mix).toBeUndefined();
			expect(messages.find((m) => m.event === 'speakers').mixed).toBeUndefined();
			const speakers = messages.find((m) => m.event === 'speakers');
			expect(speakers.speakers).toEqual(['u2-a0', 'u1-a0']);
			expect(speakers.silence).toBe(false);
			expect(forwarded()).toEqual(['u1-a0#0', 'u2-a0#0']);
		});

		it('dominant: forwards only the first listed source, following each new order', async () => {
			await openProxy({ fanIn: 'dominant' });
			bridgeWs.receive({ event: 'speakers', speakers: ['u1-a0', 'u2-a0'], silence: false });
			bridgeWs.receive(media('u1-a0', 0));
			bridgeWs.receive(media('u2-a0', 0));
			bridgeWs.receive({ event: 'speakers', speakers: ['u2-a0', 'u1-a0'], silence: false });
			bridgeWs.receive(media('u1-a0', 1));
			bridgeWs.receive(media('u2-a0', 1));
			await settle();

			expect(endpointWs.sentJson().find((m) => m.event === 'info').fanIn).toBe('dominant');
			expect(started()).toEqual(['u1-a0', 'u2-a0']);
			expect(forwarded()).toEqual(['u1-a0#0', 'u2-a0#0']);
			expect(runtime.logger.info).toHaveBeenCalledWith(expect.stringContaining('dominant speaker is now u2-a0'));
		});

		it('dominant: forwards nothing while nobody has spoken, and never the agent itself', async () => {
			await openProxy({ fanIn: 'dominant' });
			bridgeWs.receive({ event: 'speakers', speakers: [], silence: true });
			bridgeWs.receive(media('u1-a0', 0));
			bridgeWs.receive({ event: 'speakers', speakers: ['agent1-a0', 'u2-a0'], silence: false });
			bridgeWs.receive(media('u1-a0', 1));
			bridgeWs.receive(media('u2-a0', 0));
			await settle();

			expect(forwarded()).toEqual(['u2-a0#0']);
			const hints = endpointWs.sentJson().filter((m) => m.event === 'speakers').map((m) => m.speakers);
			expect(hints).toEqual([[], ['u2-a0']]);
		});

		it('dominant: forwards every source, warning once, when the bridge sends no speaker order', async () => {
			await openProxy({ fanIn: 'dominant' });
			bridgeWs.receive(media('u1-a0', 0));
			bridgeWs.receive(media('u2-a0', 0));
			await settle();

			expect(forwarded()).toEqual(['u1-a0#0', 'u2-a0#0']);
			const warnings = runtime.logger.warn.mock.calls.filter((c: string[]) => /speaker order/.test(c[0]));
			expect(warnings).toHaveLength(1);
		});

		it('dominant: gates the Opus passthrough the same way', async () => {
			await openProxy({ fanIn: 'dominant', encoding: 'audio/opus' });
			bridgeWs.receive({ event: 'speakers', speakers: ['u2-a0', 'u1-a0'], silence: false });
			bridgeWs.receive(media('u1-a0', 0));
			bridgeWs.receive(media('u2-a0', 7));
			await settle();

			expect(started()).toEqual(['u2-a0']);
			expect(forwarded()).toEqual(['u2-a0#7']);
		});

		describe('mix', () => {
			// The mock decoder turns every packet into the two samples 513 and 1027 (bytes 1,2,3,4).
			const samples = (m: any) => Array.from(new Int16Array(Uint8Array.from(Buffer.from(m.media.payload, 'base64')).buffer).slice(0, 3));
			const mixMedia = () => endpointWs.sentJson().filter((m) => m.event === 'media');

			async function openMix(inline: Record<string, unknown> = { bufferMs: 0 }, extra: Record<string, unknown> = {}) {
				vi.useFakeTimers();
				return openProxy({ fanIn: 'mix', mix: resolveMixConfig({}, inline), ...extra });
			}

			it('sums the sources into one stream on the mix tag, announced once', async () => {
				await openMix();
				bridgeWs.receive(media('u1-a0', 0));
				bridgeWs.receive(media('u2-a0', 0));
				await settle();
				vi.advanceTimersByTime(20);
				bridgeWs.receive(media('u1-a0', 1));
				vi.advanceTimersByTime(40);

				expect(started()).toEqual(['mix']);
				expect(endpointWs.sentJson().find((m) => m.event === 'start').start).toEqual({
					tag: 'mix',
					mediaFormat: { encoding: 'audio/l16', sampleRate: 24000, channels: 1 },
					customParameters: { session: 's1' },
				});
				expect(forwarded()).toEqual(['mix#0', 'mix#1']);
				// Both sources in the first frame, one in the second; the rest of each frame is silence.
				expect(mixMedia().map(samples)).toEqual([[1026, 2054, 0], [513, 1027, 0]]);
				expect(mixMedia().map((m) => m.media.timestamp)).toEqual([0, 960]);
				expect(Buffer.from(mixMedia()[0].media.payload, 'base64')).toHaveLength(960);
			});

			it('reads chunk and timestamp as the bridge writes them, as decimal strings', async () => {
				await openMix();
				// Two packets at once, 20 ms apart on the sender's clock: they belong in two frames, not one.
				bridgeWs.receive({ event: 'media', media: { tag: 'u1-a0', chunk: '7', timestamp: '8000001060', payload: OPUS_B64, audioLevel: 30 } });
				bridgeWs.receive({ event: 'media', media: { tag: 'u1-a0', chunk: '8', timestamp: '8000002020', payload: OPUS_B64, audioLevel: 30 } });
				// A repeat of an old chunk is recognised as one.
				bridgeWs.receive({ event: 'media', media: { tag: 'u1-a0', chunk: '7', timestamp: '8000001060', payload: OPUS_B64 } });
				await settle();
				vi.advanceTimersByTime(60);

				expect(mixMedia().map(samples)).toEqual([[513, 1027, 0], [513, 1027, 0]]);
				expect(decoder.decodeFrame).toHaveBeenCalledTimes(2);
			});

			it('follows a source whose numbering the bridge starts again with a new start event', async () => {
				await openMix();
				bridgeWs.receive({ event: 'media', media: { tag: 'u1-a0', chunk: '30000', timestamp: '9600', payload: OPUS_B64 } });
				await settle();
				vi.advanceTimersByTime(20);
				bridgeWs.receive({ event: 'start', start: { tag: 'u1-a0' } });
				bridgeWs.receive({ event: 'media', media: { tag: 'u1-a0', chunk: '29500', timestamp: '10560', payload: OPUS_B64 } });
				vi.advanceTimersByTime(40);

				expect(mixMedia().map(samples)).toEqual([[513, 1027, 0], [513, 1027, 0]]);
			});

			it('announces the fan-in and every option in effect in info', async () => {
				await openMix({ bufferMs: 80, gain: 'sqrt' });
				const info = endpointWs.sentJson().find((m) => m.event === 'info');
				expect(info.fanIn).toBe('mix');
				expect(info.mix).toEqual({ ...DEFAULT_MIX_CONFIG, bufferMs: 80, gain: 'sqrt' });
				const line = runtime.logger.info.mock.calls.map((c: string[]) => c[0]).find((m: string) => m.startsWith('agent: mix '));
				expect(line).toContain('bufferMs=80 (inline)');
				expect(line).toContain('frameMs=20 (default)');
				expect(line).toContain('gain=sqrt (inline)');
			});

			it('uses the defaults when given no options', async () => {
				vi.useFakeTimers();
				await openProxy({ fanIn: 'mix' });
				expect(endpointWs.sentJson().find((m) => m.event === 'info').mix).toEqual(DEFAULT_MIX_CONFIG);
			});

			it('tells the customer who is in the mix, with the bridge order', async () => {
				await openMix();
				bridgeWs.receive({ event: 'speakers', speakers: ['u2-a0', 'u1-a0'], silence: false });
				bridgeWs.receive(media('u1-a0', 0));
				await settle();
				vi.advanceTimersByTime(20);
				vi.advanceTimersByTime(400);

				const hints = endpointWs.sentJson().filter((m) => m.event === 'speakers');
				expect(hints.map((m) => m.mixed)).toEqual([[], ['u1-a0'], []]);
				expect(hints.map((m) => m.speakers)).toEqual([['u2-a0', 'u1-a0'], ['u2-a0', 'u1-a0'], ['u2-a0', 'u1-a0']]);
				expect(runtime.logger.info).toHaveBeenCalledWith(expect.stringContaining('agent: mix holds u1-a0'));
			});

			it('never mixes the agent itself, and sends nothing on a source tag', async () => {
				await openMix();
				bridgeWs.receive(media('agent1-a0', 0));
				await settle();
				vi.advanceTimersByTime(60);
				expect(mixMedia()).toEqual([]);
				expect(decoder.decodeFrame).not.toHaveBeenCalled();
			});

			it('continuous: sends silence from the start', async () => {
				await openMix({ bufferMs: 0, continuous: true });
				vi.advanceTimersByTime(60);
				expect(forwarded()).toEqual(['mix#0', 'mix#1', 'mix#2']);
				expect(mixMedia().map(samples)).toEqual([[0, 0, 0], [0, 0, 0], [0, 0, 0]]);
			});

			it('stops the mixer on close and reports what it did', async () => {
				const proxy = await openMix();
				const stats = vi.fn();
				proxy.on('mixStats', stats);
				bridgeWs.receive(media('u1-a0', 0));
				await settle();
				vi.advanceTimersByTime(20);
				proxy.close();
				const sent = mixMedia().length;
				vi.advanceTimersByTime(200);
				bridgeWs.receive(media('u1-a0', 1));

				expect(mixMedia()).toHaveLength(sent);
				expect(stats).toHaveBeenCalledWith(expect.objectContaining({ packets: 1, framesSent: 1 }));
				const ended = runtime.logger.info.mock.calls.map((c: string[]) => c[0]).find((m: string) => m.startsWith('agent: mix ended:'));
				expect(ended).toMatch(/\bpackets=1\b/);
				expect(ended).toMatch(/\bframesSent=1\b/);
				expect(decoder.free).toHaveBeenCalled();
			});

			it('is the per-source fan-in, loudly and by name, if it is ever asked to mix Opus', async () => {
				await openProxy({ fanIn: 'mix', encoding: 'audio/opus' });
				bridgeWs.receive(media('u1-a0', 3));
				await settle();
				expect(forwarded()).toEqual(['u1-a0#3']);
				expect(runtime.logger.error).toHaveBeenCalledWith(expect.stringContaining('needs PCM'));
				// What it announces is what it delivers.
				const info = endpointWs.sentJson().find((m) => m.event === 'info');
				expect(info.fanIn).toBe('per-source');
				expect(info.mix).toBeUndefined();
			});

			it('keeps the bridge\'s silence flag when it reports a change of the mix', async () => {
				await openMix();
				bridgeWs.receive({ event: 'speakers', speakers: ['u1-a0'], silence: true });
				bridgeWs.receive(media('u1-a0', 0));
				await settle();
				vi.advanceTimersByTime(20);
				const hints = endpointWs.sentJson().filter((m) => m.event === 'speakers');
				expect(hints.map((m) => [m.silence, m.mixed])).toEqual([
					[true, []],
					[true, ['u1-a0']],
				]);
			});

			it('continuous: announces the stream before its first frame, also for frames queued until the agent socket opens', async () => {
				vi.useFakeTimers();
				createProxy({ fanIn: 'mix', mix: resolveMixConfig({}, { continuous: true }) });
				await settle();
				vi.advanceTimersByTime(60); // three frames before the socket is open
				endpointWs.fire('open', {});
				const events = endpointWs.sentJson().map((m) => (m.event === 'media' ? `media#${m.media.chunk}` : m.event));
				expect(events).toEqual(['info', 'start', 'media#0', 'media#1', 'media#2']);
			});

			it('counts a failed decoder and dropped media as the per-source path does', async () => {
				decoder.ready = Promise.reject(new Error('no wasm'));
				await openMix();
				bridgeWs.receive(media('u1-a0', 0));
				await settle();
				bridgeWs.receive(media('u1-a0', 1));
				expect(runtime.writeMetric).toHaveBeenCalledWith({ name: 'agent_decoder_failure', worker: 'opus-transcriber-proxy' });
				expect(runtime.writeMetric).toHaveBeenCalledWith({ name: 'agent_media_dropped', worker: 'opus-transcriber-proxy', errorType: 'decoder_failed' });
			});

			it('ends the session when the mix cannot work, so the bridge redials and the failure shows', async () => {
				decoder.ready = Promise.reject(new Error('no wasm'));
				const proxy = await openMix();
				const errors = vi.fn();
				proxy.on('error', errors);
				for (const tag of ['u1-a0', 'u2-a0', 'u3-a0']) {
					bridgeWs.receive(media(tag, 0));
					await settle();
				}
				expect(errors).toHaveBeenCalledWith('mix: no Opus decoder initialises');
				expect(bridgeWs.closed).toBe(true);
				expect(endpointWs.closed).toBe(true);
			});
		});
	});

	describe('chat', () => {
		const MESSAGE = {
			id: 'm-8841',
			text: 'Where are we on the release?',
			from: { id: '3f2a9c1e', displayName: 'Dana' },
			mentionsAgent: true,
			timestamp: 1797951600000,
		};

		/** A host's chat that records what the proxy does with it. A post waits until the test answers it. */
		function fakeChat(extra: Record<string, unknown> = {}) {
			const chat = {
				opened: 0,
				closed: 0,
				deliver: (_message: any) => undefined as void,
				posts: [] as Array<{ text: string; inReplyTo?: string; answer: (result: any) => void; fail: (error: unknown) => void }>,
				options: {
					open: (onMessage: (message: any) => void) => {
						chat.opened++;
						chat.deliver = onMessage;
						return { close: () => void chat.closed++ };
					},
					post: (text: string, inReplyTo?: string) =>
						new Promise<any>((resolve, reject) => chat.posts.push({ text, inReplyTo, answer: resolve, fail: reject })),
					...extra,
				} as any,
			};
			return chat;
		}

		async function openWithChat(chat = fakeChat(), extra: Record<string, unknown> = {}) {
			const proxy = createProxy({ chat: chat.options, ...extra });
			const events: string[] = [];
			proxy.on('chatEvent', (event: string) => events.push(event));
			await settle();
			endpointWs.fire('open', {});
			return { proxy, chat, events };
		}

		/** Lets a chain of promises run to its end. */
		async function flush() {
			for (let i = 0; i < 20; i++) {
				await Promise.resolve();
			}
		}

		function write(chat: unknown) {
			endpointWs.receive({ event: 'chat', chat } as any);
		}

		/** Every line the proxy logged, at any level. */
		function logged(): string {
			return ['debug', 'info', 'warn', 'error']
				.flatMap((level) => runtime.logger[level].mock.calls.map((call: unknown[]) => call.map((arg) => (arg instanceof Error ? `${arg.name} ${arg.message}` : String(arg))).join(' ')))
				.join('\n');
		}

		it('announces chat in info only for an agent invited with it', async () => {
			createProxy();
			await settle();
			endpointWs.fire('open', {});
			const without = endpointWs.sentJson().find((m) => m.event === 'info');
			expect(without.version).toBe('1.3');
			expect(without).not.toHaveProperty('chat');

			endpointWs = new MockWebSocket();
			await openWithChat();
			expect(endpointWs.sentJson().find((m) => m.event === 'info').chat).toBe(true);
		});

		it("opens the room's chat once, after the agent's socket opened and active was reported, and closes it with the session", async () => {
			const chat = fakeChat();
			const order: string[] = [];
			const open = chat.options.open;
			chat.options.open = (onMessage: any) => {
				order.push('chat');
				return open(onMessage);
			};
			const proxy = createProxy({ chat: chat.options });
			proxy.on('lifecycle', (e: any) => order.push(e.state));
			await settle();
			expect(chat.opened).toBe(0);

			endpointWs.fire('open', {});
			expect(order).toEqual(['active', 'chat']);

			proxy.close();
			proxy.close();
			expect(chat.opened).toBe(1);
			expect(chat.closed).toBe(1);
		});

		it('does not open the chat of a session whose dial failed', async () => {
			const chat = fakeChat();
			const proxy = createProxy({ chat: chat.options });
			proxy.on('error', () => undefined);
			await settle();
			endpointWs.fire('error', { message: 'connect ECONNREFUSED 127.0.0.1:9094' });
			expect(chat.opened).toBe(0);
		});

		it('carries on without the chat when the host cannot open it', async () => {
			const chat = fakeChat({
				open: () => {
					throw new Error(`cannot open, last message was: ${MESSAGE.text}`);
				},
			});
			const { proxy } = await openWithChat(chat);
			expect(runtime.logger.error).toHaveBeenCalledWith("agent: the room's chat could not be opened: Error");
			expect(bridgeWs.closed).toBe(false);
			expect(() => proxy.close()).not.toThrow();
		});

		it('passes a message of the room on as a chat event with the next sequence number and the fields of the contract only', async () => {
			const { chat, events } = await openWithChat();
			const before = endpointWs.sentJson();
			const next = before[before.length - 1].sequenceNumber + 1;

			chat.deliver({ ...MESSAGE, to: 'someone', from: { ...MESSAGE.from, jid: 'dana@example.com' } });
			chat.deliver({ text: 'second', from: { id: 'abc12345' }, mentionsAgent: false, timestamp: 1797951601000 });

			expect(endpointWs.sentJson().slice(before.length)).toEqual([
				{ event: 'chat', chat: MESSAGE, sequenceNumber: next },
				{
					event: 'chat',
					chat: { text: 'second', from: { id: 'abc12345' }, mentionsAgent: false, timestamp: 1797951601000 },
					sequenceNumber: next + 1,
				},
			]);
			expect(events).toEqual(['delivered', 'delivered']);
		});

		it('passes nothing on once the session closed', async () => {
			const { proxy, chat, events } = await openWithChat();
			proxy.close();
			const sent = endpointWs.sent.length;
			chat.deliver(MESSAGE);
			expect(endpointWs.sent.length).toBe(sent);
			expect(events).toEqual([]);
		});

		it('writes what the agent sends to the room, one message at a time and in the order sent', async () => {
			const { chat, events } = await openWithChat();
			write({ text: 'first' });
			write({ text: 'second', inReplyTo: 'm-8841' });
			write({ text: 'third', inReplyTo: null });
			await flush();
			expect(chat.posts.map((p) => [p.text, p.inReplyTo])).toEqual([['first', undefined]]);

			chat.posts[0].answer({ status: 'posted', id: 'x-1' });
			await flush();
			expect(chat.posts.map((p) => [p.text, p.inReplyTo])).toEqual([
				['first', undefined],
				['second', 'm-8841'],
			]);

			chat.posts[1].answer({ status: 'posted' });
			await flush();
			expect(chat.posts[2]).toMatchObject({ text: 'third', inReplyTo: undefined });
			chat.posts[2].answer({ status: 'posted' });
			await flush();
			expect(events).toEqual(['posted', 'posted', 'posted']);
			// The agent is told nothing of it: the protocol has no result event.
			expect(endpointWs.sentJson().filter((m) => m.event === 'chat')).toEqual([]);
		});

		it('drops what an agent that was not invited with chat writes, and says so once', async () => {
			const proxy = createProxy();
			const events: string[] = [];
			proxy.on('chatEvent', (event: string) => events.push(event));
			await settle();
			endpointWs.fire('open', {});

			write({ text: 'hello' });
			write({ text: 'hello again' });

			expect(events).toEqual(['dropped_off', 'dropped_off']);
			expect(runtime.logger.info.mock.calls.filter(([line]: [string]) => /chat is not on/.test(line)).length).toBe(1);
			expect(bridgeWs.closed).toBe(false);
		});

		it('drops a message that cannot be written, and says why without its text', async () => {
			const { chat, events } = await openWithChat();
			const secret = 'do-not-log-this';
			const invalid: unknown[] = [
				undefined,
				'text',
				[secret],
				{},
				{ text: 7 },
				{ text: '' },
				{ text: ' \n\t ' },
				{ text: `${secret}${'x'.repeat(4097)}` },
				// 4098 bytes in 2049 characters.
				{ text: 'é'.repeat(2049) },
				{ text: secret, inReplyTo: '' },
				{ text: secret, inReplyTo: 7 },
				{ text: secret, inReplyTo: 'm-1\n' },
				{ text: secret, inReplyTo: 'x'.repeat(129) },
				{ text: secret, inReplyTo: 'é'.repeat(65) },
			];
			for (const message of invalid) {
				write(message);
			}
			await flush();
			expect(chat.posts).toEqual([]);
			expect(events).toEqual(invalid.map(() => 'dropped_invalid'));
			// The first at info, the others at debug: an agent can send as many as it likes.
			expect(runtime.logger.info.mock.calls.filter(([line]: [string]) => /dropped a chat message/.test(line)).length).toBe(1);
			expect(runtime.logger.debug.mock.calls.filter(([line]: [string]) => /dropped a chat message/.test(line)).length).toBe(invalid.length - 1);
			expect(runtime.logger.debug).toHaveBeenCalledWith('agent: dropped a chat message: the text is 4112 bytes, more than 4096');
			expect(logged()).not.toContain(secret);
			expect(bridgeWs.closed).toBe(false);

			// The longest that is taken, and the longest id.
			write({ text: 'é'.repeat(2048), inReplyTo: 'x'.repeat(128) });
			await flush();
			expect(chat.posts.length).toBe(1);
		});

		it('takes the longest text from its options', async () => {
			const { chat, events } = await openWithChat(fakeChat({ maxTextBytes: 5 }));
			write({ text: '123456' });
			write({ text: '12345' });
			await flush();
			expect(chat.posts.map((p) => p.text)).toEqual(['12345']);
			expect(events).toEqual(['dropped_invalid']);
		});

		it('writes no more than its messages a minute, and writes again in the next minute', async () => {
			vi.useFakeTimers();
			vi.setSystemTime(1_797_951_600_000);
			const post = vi.fn(async () => ({ status: 'posted' }));
			const { events } = await openWithChat(fakeChat({ post, maxPostsPerMinute: 2 }));

			write({ text: 'one' });
			write({ text: 'two' });
			write({ text: 'three' });
			vi.setSystemTime(1_797_951_600_000 + 59_999);
			write({ text: 'four' });
			await flush();
			expect(post.mock.calls.map(([text]) => text)).toEqual(['one', 'two']);
			expect(events).toEqual(['dropped_rate_limited', 'dropped_rate_limited', 'posted', 'posted']);
			expect(runtime.logger.warn.mock.calls.filter(([line]: [string]) => /more than 2 chat messages in a minute/.test(line)).length).toBe(1);

			vi.setSystemTime(1_797_951_600_000 + 60_000);
			write({ text: 'five' });
			write({ text: 'six' });
			write({ text: 'seven' });
			await flush();
			expect(post.mock.calls.map(([text]) => text)).toEqual(['one', 'two', 'five', 'six']);
			expect(runtime.logger.warn.mock.calls.filter(([line]: [string]) => /more than 2 chat messages in a minute/.test(line)).length).toBe(2);
			vi.useRealTimers();
		});

		it('writes 20 messages a minute by default', async () => {
			const post = vi.fn(async () => ({ status: 'posted' }));
			const { events } = await openWithChat(fakeChat({ post }));
			for (let i = 0; i < 22; i++) {
				write({ text: `message ${i}` });
				await flush();
			}
			expect(post).toHaveBeenCalledTimes(20);
			expect(events.filter((event) => event === 'dropped_rate_limited').length).toBe(2);
		});

		it('does not count a message that is not valid against the minute', async () => {
			const post = vi.fn(async () => ({ status: 'posted' }));
			await openWithChat(fakeChat({ post, maxPostsPerMinute: 1 }));
			write({ text: '' });
			write({ text: 'valid' });
			await flush();
			expect(post).toHaveBeenCalledTimes(1);
		});

		it('drops what comes on top of 16 messages that the meeting has not answered, and takes more once it answers', async () => {
			const { chat, events } = await openWithChat(fakeChat({ maxPostsPerMinute: 100 }));
			for (let i = 0; i < 18; i++) {
				write({ text: `message ${i}` });
			}
			await flush();
			expect(chat.posts.length).toBe(1);
			expect(events).toEqual(['dropped_backlog', 'dropped_backlog']);
			expect(runtime.logger.warn.mock.calls.filter(([line]: [string]) => /16 chat messages wait/.test(line)).length).toBe(1);

			chat.posts[0].answer({ status: 'posted' });
			await flush();
			write({ text: 'one more' });
			write({ text: 'one too many' });
			for (let i = 1; i < 17; i++) {
				await flush();
				chat.posts[i].answer({ status: 'posted' });
			}
			await flush();
			expect(chat.posts.map((p) => p.text)).toEqual([...Array.from({ length: 16 }, (_, i) => `message ${i}`), 'one more']);
			expect(events.filter((event) => event === 'dropped_backlog').length).toBe(3);
			expect(events.filter((event) => event === 'posted').length).toBe(17);
			// Said once a session.
			expect(runtime.logger.warn.mock.calls.filter(([line]: [string]) => /16 chat messages wait/.test(line)).length).toBe(1);
		});

		it('counts a message the meeting refused, one that did not reach it and one whose post threw, and goes on', async () => {
			const { chat, events } = await openWithChat();
			write({ text: 'refused' });
			write({ text: 'failed' });
			write({ text: 'thrown' });
			write({ text: 'taken' });
			await flush();
			chat.posts[0].answer({ status: 'refused', httpStatus: 409 });
			await flush();
			chat.posts[1].answer({ status: 'failed', reason: 'provisioning API answered 503' });
			await flush();
			chat.posts[2].fail(new TypeError('the request with "thrown" could not be sent'));
			await flush();
			chat.posts[3].answer({ status: 'posted' });
			await flush();

			expect(events).toEqual(['dropped_refused', 'dropped_failed', 'dropped_failed', 'posted']);
			expect(runtime.logger.info).toHaveBeenCalledWith('agent: the meeting did not take a chat message: HTTP 409');
			expect(runtime.logger.warn).toHaveBeenCalledWith('agent: a chat message did not reach the meeting: provisioning API answered 503');
			expect(runtime.logger.warn).toHaveBeenCalledWith('agent: a chat message did not reach the meeting: TypeError');
			expect(logged()).not.toContain('thrown');
			expect(bridgeWs.closed).toBe(false);
		});

		it('only counts an answer that comes after the session closed', async () => {
			const { proxy, chat, events } = await openWithChat();
			write({ text: 'first' });
			write({ text: 'second' });
			await flush();
			proxy.close();
			chat.posts[0].answer({ status: 'refused', httpStatus: 404 });
			await flush();
			// What the agent wrote before the session closed is still sent.
			chat.posts[1].answer({ status: 'failed', reason: 'provisioning API unreachable: timeout' });
			await flush();

			expect(events).toEqual(['dropped_refused', 'dropped_failed']);
			expect(logged()).not.toMatch(/did not take|did not reach/);
		});

		it('does not wait for audio, and clear drops none of it', async () => {
			const chat = fakeChat();
			// A small lead, so that the agent's audio stays queued in the pacer.
			await openWithChat(chat, { paceLeadMs: 20 });
			bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
			for (let i = 0; i < 5; i++) {
				endpointWs.receive({ event: 'media', media: { payload: PCM_B64 } });
			}
			write({ text: 'said while the audio waits' });
			write({ text: 'behind it' });
			await flush();
			expect(chat.posts.map((p) => p.text)).toEqual(['said while the audio waits']);

			endpointWs.receive({ event: 'clear' });
			chat.posts[0].answer({ status: 'posted' });
			await flush();
			expect(chat.posts.map((p) => p.text)).toEqual(['said while the audio waits', 'behind it']);
		});

		it('reports ended only when what the agent wrote before it left has had its answer', async () => {
			const { proxy, chat } = await openWithChat();
			const lifecycle: string[] = [];
			proxy.on('lifecycle', (e: any) => lifecycle.push(e.state));

			write({ text: 'Goodbye' });
			write({ text: 'And thanks' });
			endpointWs.receive({ event: 'end' });
			await flush();
			expect(bridgeWs.closeCode).toBe(CLOSE_CODE_AGENT_ENDED);
			expect(chat.closed).toBe(1);
			expect(lifecycle).toEqual([]);

			chat.posts[0].answer({ status: 'posted' });
			await flush();
			expect(lifecycle).toEqual([]);
			chat.posts[1].fail(new Error('no answer'));
			await flush();
			expect(lifecycle).toEqual(['ended']);
		});

		it('reports ended after 10 s when the meeting has not answered what the agent wrote before it left', async () => {
			vi.useFakeTimers();
			const { proxy, chat } = await openWithChat();
			const lifecycle: string[] = [];
			proxy.on('lifecycle', (e: any) => lifecycle.push(e.state));

			write({ text: 'Goodbye' });
			endpointWs.receive({ event: 'end' });
			await flush();
			vi.advanceTimersByTime(9_999);
			expect(lifecycle).toEqual([]);
			vi.advanceTimersByTime(1);
			expect(lifecycle).toEqual(['ended']);

			// An answer that comes after that reports nothing more.
			chat.posts[0].answer({ status: 'posted' });
			await flush();
			expect(lifecycle).toEqual(['ended']);
		});

		it('reports ended at once when the agent wrote nothing that waits', async () => {
			const { proxy } = await openWithChat();
			const lifecycle: string[] = [];
			proxy.on('lifecycle', (e: any) => lifecycle.push(e.state));
			endpointWs.receive({ event: 'end' });
			expect(lifecycle).toEqual(['ended']);
		});

		it('keeps the text of every message, in either direction, out of the log', async () => {
			const { proxy, chat } = await openWithChat(fakeChat({ maxPostsPerMinute: 3 }));
			const texts = ['from-the-room', 'posted-text', 'refused-text', 'failed-text', 'limited-text', 'reply-id-77'];
			chat.deliver({ ...MESSAGE, text: texts[0] });
			write({ text: texts[1], inReplyTo: texts[5] });
			write({ text: texts[2] });
			write({ text: texts[3] });
			write({ text: texts[4] });
			await flush();
			chat.posts[0].answer({ status: 'posted', id: 'x-1' });
			await flush();
			chat.posts[1].answer({ status: 'refused', httpStatus: 400 });
			await flush();
			chat.posts[2].answer({ status: 'failed', reason: 'provisioning API answered 502' });
			await flush();
			proxy.close();

			const lines = logged();
			for (const text of texts) {
				expect(lines).not.toContain(text);
			}
		});
	});

	it('clear empties the pacer queue (barge-in)', async () => {
		// A tiny lead budget so pushed frames stay queued rather than releasing immediately.
		const proxy = new AgentProxy(
			bridgeWs as any,
			{
				endpointUrl: 'wss://agents.example.com/session',
				createEndpointWebSocket: () => endpointWs as any,
				paceLeadMs: 20,
				fanIn: 'per-source',
			},
			runtime,
		);
		const frames: any[] = [];
		proxy.on('audioFrame', (data: any) => frames.push(data));

		endpointWs.fire('open', {});
		await settle();
		bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
		for (let i = 0; i < 5; i++) {
			endpointWs.receive({ event: 'media', media: { payload: PCM_B64 } });
		}
		await settle();
		const releasedBefore = frames.length;
		expect(releasedBefore).toBeLessThan(5);

		endpointWs.receive({ event: 'clear' });
		await new Promise((resolve) => setTimeout(resolve, 80));
		// Nothing further was released after the clear.
		expect(frames.length).toBe(releasedBefore);
	});

	it('echoes marks after the audio queued ahead of them', async () => {
		createProxy();
		await settle();
		endpointWs.fire('open', {});
		await settle();
		bridgeWs.receive({ event: 'sources', exports: [], requests: ['agent1-a0'] });
		endpointWs.receive({ event: 'media', media: { payload: PCM_B64 } });
		endpointWs.receive({ event: 'mark', mark: { name: 'checkpoint-1' } });
		await settle();

		const marks = endpointWs.sentJson().filter((m) => m.event === 'mark');
		expect(marks.length).toBe(1);
		expect(marks[0].mark.name).toBe('checkpoint-1');
	});

	it('closes the bridge socket when the endpoint leg fails', async () => {
		const proxy = createProxy();
		const events: string[] = [];
		proxy.on('error', () => events.push('error'));
		proxy.on('closed', () => events.push('closed'));

		await settle();
		endpointWs.fire('error', { message: 'connection refused' });

		expect(events).toEqual(['error', 'closed']);
		expect(bridgeWs.closed).toBe(true);
	});

	it('responds to bridge pings', async () => {
		createProxy();
		await settle();
		bridgeWs.receive({ event: 'ping', id: 7 });
		const pongs = bridgeWs.sentJson().filter((m) => m.event === 'pong');
		expect(pongs).toEqual([{ event: 'pong', id: 7 }]);
	});
});
