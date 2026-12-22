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
 * Tests for ChatStream: an agent's chat stream (server-sent events, the last event id, reconnecting, the end),
 * with a fake transport on a fake clock.
 */

import { describe, it, expect, vi } from 'vitest';
import { ChatStream, type AgentChatMessage, type ChatStreamEvent, type ChatStreamOptions } from '../../src/agent/chatStream';
import type { ChatStreamSink } from '../../src/agent/ProvisioningClient';

/** A clock that only moves when told to, running the timers that fall due on the way. */
function fakeClock() {
	let t = 0;
	let timers: Array<{ fn: () => void; at: number }> = [];
	return {
		now: () => t,
		setTimer: (fn: () => void, ms: number) => {
			const handle = { fn, at: t + ms };
			timers.push(handle);
			return handle;
		},
		clearTimer: (handle: unknown) => {
			timers = timers.filter((timer) => timer !== handle);
		},
		advance(ms: number) {
			const end = t + ms;
			for (;;) {
				const next = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
				if (!next) break;
				timers = timers.filter((timer) => timer !== next);
				t = next.at;
				next.fn();
			}
			t = end;
		},
		/** How long from now each pending timer fires, the soonest first. */
		pending: () => timers.map((timer) => timer.at - t).sort((a, b) => a - b),
	};
}

interface Attempt {
	lastEventId: string | undefined;
	sink: ChatStreamSink;
	close: ReturnType<typeof vi.fn>;
}

function setup(overrides: Partial<ChatStreamOptions> = {}) {
	const clock = fakeClock();
	const attempts: Attempt[] = [];
	const messages: AgentChatMessage[] = [];
	const events: ChatStreamEvent[] = [];
	const logger = { info: vi.fn(), warn: vi.fn() };
	const stream = new ChatStream({
		open: (lastEventId, sink) => {
			const attempt = { lastEventId, sink, close: vi.fn() };
			attempts.push(attempt);
			return { close: attempt.close };
		},
		onMessage: (message) => messages.push(message),
		onEvent: (event) => events.push(event),
		logger,
		label: 'agent agent-1',
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		random: () => 0,
		...overrides,
	});
	/** The sink of the latest attempt. */
	const sink = () => attempts[attempts.length - 1].sink;
	/** Starts the stream and has its first attempt open. */
	const open = () => {
		stream.start();
		sink().onOpen();
	};
	/** Every line logged, at any level. */
	const logged = () => [...logger.info.mock.calls, ...logger.warn.mock.calls].map((call) => call.join(' '));
	return { stream, clock, attempts, messages, events, logger, sink, open, logged };
}

const OPEN = ': open\n\n';
const KEEPALIVE = ': keepalive\n\n';

function chat(eventId: string, message: unknown): string {
	return `id: ${eventId}\nevent: chat\ndata: ${JSON.stringify(message)}\n\n`;
}

const dana: AgentChatMessage = {
	id: 'm-8841',
	text: 'Agent, what did we decide?',
	from: { id: '3f2a9c1e', displayName: 'Dana' },
	mentionsAgent: true,
	timestamp: 1797951600000,
};
const sam: AgentChatMessage = { text: 'Zażółć gęślą jaźń 👋', from: { id: 'b71e04aa' }, mentionsAgent: false, timestamp: 1797951601000 };

describe('ChatStream', () => {
	describe('start', () => {
		it('opens the stream with no last event id, once, and counts the open', () => {
			const { stream, attempts, events, sink, logged } = setup();
			expect(attempts).toHaveLength(0);
			stream.start();
			stream.start();
			expect(attempts).toHaveLength(1);
			expect(attempts[0].lastEventId).toBeUndefined();
			expect(events).toEqual([]);
			sink().onOpen();
			sink().onOpen();
			expect(events).toEqual(['stream_opened']);
			expect(logged()).toEqual([]);
		});

		it('runs without a counter', () => {
			const t = setup({ onEvent: undefined });
			t.open();
			t.sink().onData(chat('e-1', dana));
			t.sink().onClose('aborted');
			expect(t.messages).toEqual([dana]);
		});
	});

	describe('parsing', () => {
		it('passes a chat event on as a message with the fields of the contract and no others', () => {
			const t = setup();
			t.open();
			t.sink().onData(OPEN + chat('9f3c2a17-42', { ...dana, room: 'internal', from: { ...dana.from, jid: 'dana@example.com' } }));
			expect(t.messages).toEqual([dana]);
			expect(Object.keys(t.messages[0]).sort()).toEqual(['from', 'id', 'mentionsAgent', 'text', 'timestamp']);
			expect(Object.keys(t.messages[0].from).sort()).toEqual(['displayName', 'id']);
		});

		it('leaves out an id and a display name that the event does not have', () => {
			const t = setup();
			t.open();
			t.sink().onData(chat('9f3c2a17-43', sam));
			expect(t.messages).toEqual([sam]);
			expect(t.messages[0]).not.toHaveProperty('id');
			expect(t.messages[0].from).not.toHaveProperty('displayName');
		});

		it('reads a stream cut into chunks at any position', () => {
			const body = OPEN + chat('9f3c2a17-42', dana) + KEEPALIVE + chat('9f3c2a17-43', sam);
			for (let cut = 0; cut <= body.length; cut++) {
				const t = setup();
				t.open();
				t.sink().onData(body.slice(0, cut));
				t.sink().onData(body.slice(cut));
				expect(t.messages, `cut at ${cut}`).toEqual([dana, sam]);
				expect(t.events, `cut at ${cut}`).toEqual(['stream_opened']);
			}
			const t = setup();
			t.open();
			for (let i = 0; i < body.length; i++) {
				t.sink().onData(body[i]);
			}
			expect(t.messages).toEqual([dana, sam]);
		});

		it('accepts \\r\\n line ends, also when a chunk ends between the two', () => {
			const body = ('id: 9f3c2a17-41\n' + OPEN + chat('9f3c2a17-42', dana)).replace(/\n/g, '\r\n');
			for (let cut = 0; cut <= body.length; cut++) {
				const t = setup();
				t.open();
				t.sink().onData(body.slice(0, cut));
				t.sink().onData(body.slice(cut));
				expect(t.messages, `cut at ${cut}`).toEqual([dana]);
				t.sink().onClose('aborted');
				t.clock.advance(500);
				expect(t.attempts[1].lastEventId, `cut at ${cut}`).toBe('9f3c2a17-42');
			}
		});

		it('joins the data lines of a block, takes one space off a value, and ignores comments, other fields and other events', () => {
			const t = setup();
			t.open();
			t.sink().onData(
				[
					': a comment',
					'retry: 3000',
					'a line with no colon',
					'event: chat',
					'data:{"text":"in two lines",',
					'data:  "from":{"id":"3f2a9c1e"},"mentionsAgent":false,"timestamp":1}',
					'',
					'event: typing',
					`data: ${JSON.stringify(dana)}`,
					'',
					`data: ${JSON.stringify(dana)}`,
					'',
					'id:  spaced',
					'',
					'',
				].join('\n'),
			);
			expect(t.messages).toEqual([{ text: 'in two lines', from: { id: '3f2a9c1e' }, mentionsAgent: false, timestamp: 1 }]);
			expect(t.events).toEqual(['stream_opened']);
			t.sink().onClose('aborted');
			t.clock.advance(500);
			expect(t.attempts[1].lastEventId).toBe(' spaced');
		});

		it('takes the id of a block without data as the last event id, and dispatches nothing for it', () => {
			const t = setup();
			t.open();
			t.sink().onData('id: 9f3c2a17-41\n: open\n\nid: 9f3c2a17-42\nevent: chat\n\n');
			expect(t.messages).toEqual([]);
			expect(t.events).toEqual(['stream_opened']);
			t.sink().onClose('aborted');
			t.clock.advance(500);
			expect(t.attempts[1].lastEventId).toBe('9f3c2a17-42');
		});

		it('forgets the last event id at a block whose id is empty', () => {
			const t = setup();
			t.open();
			t.sink().onData('id: 9f3c2a17-41\n\nid:\n\n');
			t.sink().onClose('aborted');
			t.clock.advance(500);
			expect(t.attempts[1].lastEventId).toBeUndefined();
		});
	});

	describe('a chat event that is not a valid message', () => {
		const invalid = [
			'',
			'not json',
			'null',
			'"text"',
			'[]',
			JSON.stringify({ ...dana, text: '' }),
			JSON.stringify({ ...dana, text: 7 }),
			JSON.stringify({ ...dana, text: undefined }),
			JSON.stringify({ ...dana, from: undefined }),
			JSON.stringify({ ...dana, from: null }),
			JSON.stringify({ ...dana, from: 'Dana' }),
			JSON.stringify({ ...dana, from: { displayName: 'Dana' } }),
			JSON.stringify({ ...dana, from: { id: '' } }),
			JSON.stringify({ ...dana, from: { id: '3f2a9c1e', displayName: 7 } }),
			JSON.stringify({ ...dana, mentionsAgent: 'true' }),
			JSON.stringify({ ...dana, mentionsAgent: undefined }),
			JSON.stringify({ ...dana, timestamp: '1797951600000' }),
			JSON.stringify(dana).replace('1797951600000', '1e999'),
			JSON.stringify({ ...dana, id: 7 }),
			JSON.stringify({ ...dana, id: null }),
		];

		it('is dropped and counted, warned about once without its content, and the stream goes on', () => {
			const t = setup();
			t.open();
			invalid.forEach((data, i) => t.sink().onData(`id: e-${i}\nevent: chat\ndata: ${data}\n\n`));
			expect(t.messages).toEqual([]);
			expect(t.events).toEqual(['stream_opened', ...invalid.map(() => 'stream_invalid_frame')]);
			expect(t.logger.warn.mock.calls).toEqual([
				['Chat stream for agent agent-1: dropped a chat event that is not a valid message (said once)'],
			]);
			t.sink().onData(chat('e-99', dana));
			expect(t.messages).toEqual([dana]);
			expect(t.attempts[0].close).not.toHaveBeenCalled();
		});

		it('is not asked for again: its id is the last event id', () => {
			const t = setup();
			t.open();
			t.sink().onData(chat('e-1', dana) + 'id: e-2\nevent: chat\ndata: not json\n\n');
			t.sink().onClose('aborted');
			t.clock.advance(500);
			expect(t.attempts[1].lastEventId).toBe('e-2');
		});
	});

	describe('a drop', () => {
		it('reopens with the id of the last block that was read whole, after the first delay', () => {
			const t = setup();
			t.open();
			t.sink().onData('id: e-41\n: open\n\n' + chat('e-42', dana) + 'id: e-43\nevent: chat\ndata: {"text":"cut sh');
			t.sink().onClose('aborted');
			expect(t.events).toEqual(['stream_opened', 'stream_dropped']);
			expect(t.attempts[0].close).toHaveBeenCalledTimes(1);
			t.clock.advance(499);
			expect(t.attempts).toHaveLength(1);
			t.clock.advance(1);
			expect(t.attempts).toHaveLength(2);
			expect(t.attempts[1].lastEventId).toBe('e-42');

			// What was left of the cut block does not run into the new stream.
			t.sink().onOpen();
			t.sink().onData(OPEN + chat('e-43', sam));
			expect(t.messages).toEqual([dana, sam]);
			expect(t.events).toEqual(['stream_opened', 'stream_dropped', 'stream_opened']);
		});

		it('doubles the delay with every reopen, up to the cap', () => {
			const t = setup();
			t.stream.start();
			const waits: number[] = [];
			for (let i = 0; i < 8; i++) {
				t.sink().onClose('connect ECONNREFUSED 10.0.0.1:5280');
				expect(t.clock.pending()).toHaveLength(1);
				waits.push(t.clock.pending()[0]);
				t.clock.advance(waits[i] - 1);
				expect(t.attempts).toHaveLength(i + 1);
				t.clock.advance(1);
				expect(t.attempts).toHaveLength(i + 2);
			}
			expect(waits).toEqual([500, 1000, 2000, 4000, 8000, 15000, 15000, 15000]);
			expect(t.events).toEqual(waits.map(() => 'stream_failed'));
			expect(t.attempts.every((attempt) => attempt.lastEventId === undefined)).toBe(true);
		});

		it('takes the first delay and the cap from its options', () => {
			const t = setup({ retryDelayMs: 100, maxRetryDelayMs: 250 });
			t.stream.start();
			const waits: number[] = [];
			for (let i = 0; i < 4; i++) {
				t.sink().onClose('timeout');
				waits.push(t.clock.pending()[0]);
				t.clock.advance(waits[i]);
			}
			expect(waits).toEqual([100, 200, 250, 250]);
		});

		it('goes back to the first delay only after a stream stayed open for 30 s', () => {
			const t = setup();
			t.stream.start();
			t.sink().onClose('timeout');
			t.clock.advance(500);
			t.sink().onClose('timeout');
			t.clock.advance(1000);

			// A stream that opens and drops again keeps the delay growing.
			t.sink().onOpen();
			t.clock.advance(29_999);
			t.sink().onClose('aborted');
			expect(t.clock.pending()).toEqual([2000]);
			t.clock.advance(2000);

			t.sink().onOpen();
			t.clock.advance(30_000);
			t.sink().onClose('aborted');
			expect(t.clock.pending()).toEqual([500]);
			t.clock.advance(500);
			t.sink().onClose('timeout');
			expect(t.clock.pending()).toEqual([1000]);
		});

		it('adds up to a fifth of jitter to a delay, never less than the delay', () => {
			for (const [random, expected] of [
				[0, [500, 1000, 15000]],
				[0.5, [550, 1100, 16500]],
				[0.999999, [600, 1200, 18000]],
			] as const) {
				const t = setup({ random: () => random });
				t.stream.start();
				const waits: number[] = [];
				for (let i = 0; i < 6; i++) {
					t.sink().onClose('timeout');
					waits.push(t.clock.pending()[0]);
					t.clock.advance(waits[i]);
				}
				expect([waits[0], waits[1], waits[5]], `random ${random}`).toEqual(expected);
			}
		});

		it('warns at the first failure of a run, says when the stream is open again, and logs nothing in between', () => {
			const t = setup();
			t.open();
			t.sink().onClose('aborted');
			t.clock.advance(500);
			t.sink().onRefused(503, '{"error":"Too many chat streams"}');
			t.clock.advance(1000);
			t.sink().onClose('timeout');
			expect(t.logger.warn.mock.calls).toEqual([['Chat stream for agent agent-1 dropped: aborted']]);
			expect(t.logger.info).not.toHaveBeenCalled();

			t.clock.advance(2000);
			t.sink().onOpen();
			expect(t.logger.info.mock.calls).toEqual([['Chat stream for agent agent-1 is open again']]);

			t.sink().onClose('aborted');
			expect(t.logger.warn.mock.calls).toEqual([
				['Chat stream for agent agent-1 dropped: aborted'],
				['Chat stream for agent agent-1 dropped: aborted'],
			]);
			expect(t.events).toEqual(['stream_opened', 'stream_dropped', 'stream_failed', 'stream_failed', 'stream_opened', 'stream_dropped']);
		});

		it('says once that the first attempt did not open', () => {
			const t = setup();
			t.stream.start();
			t.sink().onClose('connect ECONNREFUSED 10.0.0.1:5280');
			t.clock.advance(500);
			t.sink().onClose('connect ECONNREFUSED 10.0.0.1:5280');
			expect(t.logger.warn.mock.calls).toEqual([['Chat stream for agent agent-1 did not open: connect ECONNREFUSED 10.0.0.1:5280']]);
		});
	});

	describe('an answer that is not a stream', () => {
		it('is retried when it is not the end of the agent, its room or its chat: 401, 429, 502, 503', () => {
			for (const status of [401, 429, 502, 503]) {
				const t = setup();
				t.stream.start();
				t.sink().onRefused(status, '{"error":"Too many chat streams"}');
				expect(t.events, `${status}`).toEqual(['stream_failed']);
				expect(t.logger.warn.mock.calls, `${status}`).toEqual([[`Chat stream for agent agent-1 did not open: HTTP ${status}`]]);
				t.clock.advance(500);
				expect(t.attempts, `${status}`).toHaveLength(2);
				t.sink().onOpen();
				expect(t.events, `${status}`).toEqual(['stream_failed', 'stream_opened']);
			}
		});

		it('ends the stream for good when it is a 404 or a 409', () => {
			for (const status of [404, 409]) {
				const t = setup();
				t.stream.start();
				t.sink().onRefused(status, '{"error":"The agent is not connected"}');
				expect(t.events, `${status}`).toEqual(['stream_ended']);
				expect(t.attempts[0].close, `${status}`).toHaveBeenCalledTimes(1);
				expect(t.logged(), `${status}`).toEqual([`Chat stream for agent agent-1 ended: HTTP ${status}`]);
				expect(t.logger.warn, `${status}`).not.toHaveBeenCalled();
				t.clock.advance(3_600_000);
				expect(t.attempts, `${status}`).toHaveLength(1);
				expect(t.clock.pending(), `${status}`).toEqual([]);
			}
		});

		it('ends a stream that had been open, when the reopen is answered 409', () => {
			const t = setup();
			t.open();
			t.sink().onClose('aborted');
			t.clock.advance(500);
			t.sink().onRefused(409, '{"error":"The agent is not connected"}');
			expect(t.events).toEqual(['stream_opened', 'stream_dropped', 'stream_ended']);
			t.clock.advance(3_600_000);
			expect(t.attempts).toHaveLength(2);
		});
	});

	describe('silence', () => {
		it('reopens a stream with no byte for the idle timeout, counted from the last one', () => {
			const t = setup();
			t.open();
			t.sink().onData('id: e-1\n: open\n\n');
			t.clock.advance(30_000);
			t.sink().onData(':');
			t.clock.advance(44_999);
			expect(t.attempts[0].close).not.toHaveBeenCalled();
			expect(t.events).toEqual(['stream_opened']);
			t.clock.advance(1);
			expect(t.attempts[0].close).toHaveBeenCalledTimes(1);
			expect(t.events).toEqual(['stream_opened', 'stream_dropped']);
			expect(t.logger.warn.mock.calls).toEqual([['Chat stream for agent agent-1 dropped: no data for 45000 ms']]);
			t.clock.advance(500);
			expect(t.attempts).toHaveLength(2);
			expect(t.attempts[1].lastEventId).toBe('e-1');
		});

		it('watches a stream from the moment it opens, with the timeout of its options', () => {
			const t = setup({ idleTimeoutMs: 1000 });
			t.open();
			t.clock.advance(999);
			expect(t.events).toEqual(['stream_opened']);
			t.clock.advance(1);
			expect(t.events).toEqual(['stream_opened', 'stream_dropped']);
		});

		it("does not watch an attempt that has not opened: that wait is the transport's", () => {
			const t = setup();
			t.stream.start();
			expect(t.clock.pending()).toEqual([]);
			t.clock.advance(3_600_000);
			expect(t.attempts).toHaveLength(1);
			expect(t.events).toEqual([]);
		});
	});

	describe('a block that does not end', () => {
		it('breaks the stream at the limit, which is reopened after that block, with one warning', () => {
			const t = setup({ maxFrameBytes: 64 });
			t.open();
			t.sink().onData('id: e-1\n: open\n\n');
			t.sink().onData('id: e-2\nevent: chat\ndata: ' + 'x'.repeat(38));
			expect(t.events).toEqual(['stream_opened']);
			t.sink().onData('x');
			expect(t.attempts[0].close).toHaveBeenCalledTimes(1);
			expect(t.events).toEqual(['stream_opened', 'stream_dropped']);
			expect(t.logged()).toEqual(['Chat stream for agent agent-1 dropped: a block is longer than 64 bytes']);
			expect(t.messages).toEqual([]);
			t.clock.advance(500);
			expect(t.attempts).toHaveLength(2);
			expect(t.attempts[1].lastEventId).toBe('e-2');
		});

		it('keeps the last event id when the block has none', () => {
			const t = setup({ maxFrameBytes: 64 });
			t.open();
			t.sink().onData('id: e-1\n: open\n\n' + 'data: ' + 'x'.repeat(64));
			t.clock.advance(500);
			expect(t.attempts[1].lastEventId).toBe('e-1');
		});

		it('counts bytes, lets a block of exactly the limit through, and counts each block from its start', () => {
			const block = chat('e-2', { ...dana, text: 'zażółć'.repeat(8) });
			const bytes = Buffer.byteLength(block);
			expect(bytes).toBeGreaterThan(block.length);

			const fits = setup({ maxFrameBytes: bytes });
			fits.open();
			fits.sink().onData(block + block + KEEPALIVE.repeat(20) + block);
			expect(fits.messages).toHaveLength(3);
			expect(fits.events).toEqual(['stream_opened']);

			const over = setup({ maxFrameBytes: bytes - 1 });
			over.open();
			over.sink().onData(block);
			expect(over.messages).toEqual([]);
			expect(over.events).toEqual(['stream_opened', 'stream_dropped']);
		});
	});

	describe('an end event', () => {
		it.each(['replaced', 'agent_gone'])('ends the stream for good (%s)', (reason) => {
			const t = setup();
			t.open();
			t.sink().onData(OPEN + chat('e-1', dana) + `event: end\ndata: {"reason":"${reason}"}\n\n` + chat('e-2', sam));
			expect(t.messages).toEqual([dana]);
			expect(t.events).toEqual(['stream_opened', 'stream_ended']);
			expect(t.attempts[0].close).toHaveBeenCalledTimes(1);
			expect(t.logged()).toEqual([`Chat stream for agent agent-1 ended: ${reason}`]);
			expect(t.logger.warn).not.toHaveBeenCalled();

			t.sink().onData(chat('e-3', sam));
			t.sink().onClose('closed by the server');
			t.clock.advance(3_600_000);
			expect(t.attempts).toHaveLength(1);
			expect(t.clock.pending()).toEqual([]);
			expect(t.messages).toEqual([dana]);
			expect(t.events).toEqual(['stream_opened', 'stream_ended']);
		});

		it('ends the stream whatever its reason, and logs only a reason that is a short token', () => {
			for (const [data, logged] of [
				['{"reason":"shutdown"}', 'shutdown'],
				['{"reason":"two words\\nand a line"}', 'no reason given'],
				[`{"reason":"${'x'.repeat(65)}"}`, 'no reason given'],
				['{"reason":7}', 'no reason given'],
				['{}', 'no reason given'],
				['null', 'no reason given'],
				['not json', 'no reason given'],
			]) {
				const t = setup();
				t.open();
				t.sink().onData(`event: end\ndata: ${data}\n\n`);
				expect(t.events, data).toEqual(['stream_opened', 'stream_ended']);
				expect(t.logged(), data).toEqual([`Chat stream for agent agent-1 ended: ${logged}`]);
				t.sink().onClose('closed by the server');
				t.clock.advance(3_600_000);
				expect(t.attempts, data).toHaveLength(1);
			}
		});
	});

	describe('close', () => {
		it('closes the transport and stops everything: no callback after it, whatever the transport still reports', () => {
			const t = setup();
			t.open();
			t.sink().onData(OPEN + chat('e-1', dana));
			t.stream.close();
			t.stream.close();
			expect(t.attempts[0].close).toHaveBeenCalledTimes(1);
			expect(t.clock.pending()).toEqual([]);

			t.sink().onData(chat('e-2', sam));
			t.sink().onData('event: end\ndata: {"reason":"agent_gone"}\n\n');
			t.sink().onClose('aborted');
			t.sink().onOpen();
			t.sink().onRefused(503, '');
			t.clock.advance(3_600_000);
			t.stream.start();
			expect(t.messages).toEqual([dana]);
			expect(t.events).toEqual(['stream_opened']);
			expect(t.attempts).toHaveLength(1);
			expect(t.logged()).toEqual([]);
		});

		it('cancels a reopen that was waiting', () => {
			const t = setup();
			t.open();
			t.sink().onClose('aborted');
			t.stream.close();
			expect(t.clock.pending()).toEqual([]);
			t.clock.advance(3_600_000);
			expect(t.attempts).toHaveLength(1);
		});

		it('leaves a stream that was never started unopened', () => {
			const t = setup();
			t.stream.close();
			t.stream.start();
			expect(t.attempts).toHaveLength(0);
		});

		it('stops in the middle of a chunk when a handler closes the stream', () => {
			const seen: AgentChatMessage[] = [];
			const t = setup({
				onMessage: (message) => {
					seen.push(message);
					t.stream.close();
				},
			});
			t.open();
			t.sink().onData(chat('e-1', dana) + chat('e-2', sam));
			expect(seen).toEqual([dana]);
			expect(t.attempts[0].close).toHaveBeenCalledTimes(1);
		});
	});

	describe('a transport that does not keep to the sink contract', () => {
		it('is not heard once its attempt is over', () => {
			const t = setup();
			t.open();
			const first = t.sink();
			first.onClose('aborted');
			first.onClose('aborted');
			expect(t.clock.pending()).toEqual([500]);
			t.clock.advance(500);
			t.sink().onOpen();

			first.onData(chat('e-9', dana));
			first.onRefused(404, '');
			first.onClose('aborted');
			first.onOpen();
			expect(t.messages).toEqual([]);
			expect(t.events).toEqual(['stream_opened', 'stream_dropped', 'stream_opened']);
			t.clock.advance(44_999);
			expect(t.attempts).toHaveLength(2);
		});

		it('gets no hearing for data before the stream opened', () => {
			const t = setup();
			t.stream.start();
			t.sink().onData(chat('e-1', dana));
			t.sink().onOpen();
			expect(t.messages).toEqual([]);
			t.sink().onClose('aborted');
			t.clock.advance(500);
			expect(t.attempts[1].lastEventId).toBeUndefined();
		});

		it('counts as an attempt that did not open when it throws', () => {
			const opens: Array<string | undefined> = [];
			const t = setup({
				open: (lastEventId) => {
					opens.push(lastEventId);
					throw new TypeError('Invalid URL');
				},
			});
			t.stream.start();
			expect(t.events).toEqual(['stream_failed']);
			expect(t.logger.warn.mock.calls).toEqual([['Chat stream for agent agent-1 did not open: Invalid URL']]);
			t.clock.advance(500);
			expect(opens).toHaveLength(2);
			expect(t.clock.pending()).toEqual([1000]);
		});

		it('is closed when it answered before it returned its handle', () => {
			for (const [answer, events, reopens] of [
				[(sink: ChatStreamSink) => sink.onRefused(404, ''), ['stream_ended'], 0],
				[(sink: ChatStreamSink) => sink.onRefused(503, ''), ['stream_failed'], 1],
				[(sink: ChatStreamSink) => sink.onClose('timeout'), ['stream_failed'], 1],
			] as const) {
				const close = vi.fn();
				let opens = 0;
				const t = setup({
					open: (_lastEventId, sink) => {
						if (opens++ === 0) {
							answer(sink);
						}
						return { close };
					},
				});
				t.stream.start();
				expect(t.events).toEqual(events);
				expect(close).toHaveBeenCalledTimes(1);
				t.clock.advance(500);
				expect(opens).toBe(1 + reopens);
			}
		});
	});

	describe('a handler that throws', () => {
		it('does not stop the stream, and is logged by the name of what it threw only', () => {
			const seen: AgentChatMessage[] = [];
			const t = setup({
				onMessage: (message) => {
					seen.push(message);
					if (seen.length === 1) {
						throw new TypeError(`cannot pass on "${message.text}"`);
					}
				},
				onEvent: (event) => {
					if (event === 'stream_dropped') {
						throw 'not an error';
					}
				},
			});
			t.open();
			t.sink().onData(chat('e-1', dana) + chat('e-2', sam));
			expect(seen).toEqual([dana, sam]);
			t.sink().onClose('aborted');
			expect(t.logger.warn.mock.calls).toEqual([
				['Chat stream for agent agent-1: onMessage threw TypeError'],
				['Chat stream for agent agent-1 dropped: aborted'],
				['Chat stream for agent agent-1: onEvent threw string'],
			]);
			t.clock.advance(500);
			expect(t.attempts).toHaveLength(2);
		});
	});

	it('never logs the text or the sender of a message', () => {
		const t = setup({ maxFrameBytes: 400 });
		t.open();
		t.sink().onData(
			OPEN + chat('e-1', dana) + chat('e-2', { ...dana, timestamp: 'soon' }) + chat('e-3', { ...dana, extra: 'x'.repeat(400) }),
		);
		t.clock.advance(500);
		t.sink().onOpen();
		t.sink().onData(chat('e-4', dana) + 'event: end\ndata: {"reason":"Agent, what did we decide?"}\n\n');
		expect(t.events).toEqual(['stream_opened', 'stream_invalid_frame', 'stream_dropped', 'stream_opened', 'stream_ended']);
		expect(t.logged()).toHaveLength(4);
		for (const line of t.logged()) {
			expect(line).not.toMatch(/decide|Dana|3f2a9c1e|m-8841/);
		}
	});

	it('runs on its own timers and jitter by default', () => {
		vi.useFakeTimers();
		const attempts: ChatStreamSink[] = [];
		const stream = new ChatStream({
			open: (_lastEventId, sink) => {
				attempts.push(sink);
				return { close: () => undefined };
			},
			onMessage: () => undefined,
			logger: { info: vi.fn(), warn: vi.fn() },
			label: 'agent agent-1',
		});
		stream.start();
		attempts[0].onClose('timeout');
		vi.advanceTimersByTime(499);
		expect(attempts).toHaveLength(1);
		vi.advanceTimersByTime(101);
		expect(attempts).toHaveLength(2);

		attempts[1].onOpen();
		vi.advanceTimersByTime(44_999);
		expect(attempts).toHaveLength(2);
		vi.advanceTimersByTime(1 + 1200);
		expect(attempts).toHaveLength(3);

		stream.close();
		vi.advanceTimersByTime(3_600_000);
		expect(attempts).toHaveLength(3);
	});
});
