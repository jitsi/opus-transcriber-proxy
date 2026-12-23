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

import { unrefTimer } from '../translate/timers';
import type { ChatStreamSink, ProvisioningClientOptions } from './ProvisioningClient';

/** One message of the room's public chat, as the agent gets it. */
export interface AgentChatMessage {
	id?: string;
	text: string;
	from: { id: string; displayName?: string };
	mentionsAgent: boolean;
	timestamp: number;
}

export type ChatStreamEvent = 'stream_opened' | 'stream_dropped' | 'stream_failed' | 'stream_ended' | 'stream_invalid_frame';

export interface ChatStreamOptions {
	/** The transport: opens the stream once and reports to the sink as [ChatStreamSink] says. */
	open: (lastEventId: string | undefined, sink: ChatStreamSink) => { close(): void };
	onMessage: (message: AgentChatMessage) => void;
	/** For counting. */
	onEvent?: (event: ChatStreamEvent) => void;
	logger: ProvisioningClientOptions['logger'];
	/** Names the agent in log lines (`Chat stream for <label> ...`). */
	label: string;
	/** The first reconnect delay (ms). Default 500. */
	retryDelayMs?: number;
	/** The longest reconnect delay (ms), before jitter. Default 15000. */
	maxRetryDelayMs?: number;
	/** An open stream with no byte for this long (ms) is reopened. Default 45000: three missed keepalives. */
	idleTimeoutMs?: number;
	/** A block still unfinished after this many bytes is a broken stream. Default 65536. */
	maxFrameBytes?: number;
	/** Injectable wall clock (ms). Defaults to Date.now. */
	now?: () => number;
	/** Injectable timer, defaults to an unref'd setTimeout/clearTimeout. */
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
	/** Injectable source of the jitter, in [0, 1). Defaults to Math.random. */
	random?: () => number;
}

/** A stream that stayed open this long (ms) worked: the reconnect delay starts over. */
const STABLE_OPEN_MS = 30_000;
/** The most a reconnect delay is lengthened by, so that streams dropped together do not all come back at once. */
const MAX_JITTER = 0.2;

const utf8 = new TextEncoder();

/**
 * One agent's chat stream for the life of one relay session. It reads the meeting server's server-sent events,
 * hands each chat message to `onMessage`, and reopens a stream that dropped with the id of the last block it read
 * whole, so that the server replays what was missed. An `end` event, or a 404 or 409 answer, is the end for good:
 * the agent, its room or its chat is gone, or a newer session holds the stream.
 *
 * It knows nothing of HTTP: `open` is the transport. Clock, timers and jitter are injectable, as in `MediaPacer`.
 * Chat text never reaches the log: a line carries a reason, a status or a count.
 */
export class ChatStream {
	private readonly options: ChatStreamOptions;
	private readonly retryDelayMs: number;
	private readonly maxRetryDelayMs: number;
	private readonly idleTimeoutMs: number;
	private readonly maxFrameBytes: number;
	private readonly now: () => number;
	private readonly setTimer: (fn: () => void, ms: number) => unknown;
	private readonly clearTimer: (handle: unknown) => void;
	private readonly random: () => number;

	private started = false;
	/** Closed by the owner, or over for good. */
	private done = false;
	/** The attempt whose sink is listened to. A transport that reports late, or twice, is not heard. */
	private attempt?: object;
	private handle?: { close(): void };
	private isOpen = false;
	private openedAt = 0;
	private lastEventId?: string;
	private delayMs: number;
	/** Drops and attempts that did not open since a stream last opened. */
	private failures = 0;
	private retryTimer: unknown = undefined;
	private idleTimer: unknown = undefined;
	private warnedInvalidFrame = false;

	/** The line and the block that are not finished yet, and their size in bytes. */
	private line = '';
	private lineBytes = 0;
	private blockBytes = 0;
	private blockId?: string;
	private blockEvent?: string;
	private blockData?: string;

	constructor(options: ChatStreamOptions) {
		this.options = options;
		this.retryDelayMs = options.retryDelayMs ?? 500;
		this.maxRetryDelayMs = options.maxRetryDelayMs ?? 15_000;
		this.idleTimeoutMs = options.idleTimeoutMs ?? 45_000;
		this.maxFrameBytes = options.maxFrameBytes ?? 65_536;
		this.now = options.now ?? Date.now;
		this.setTimer =
			options.setTimer ??
			((fn, ms) => {
				const t = setTimeout(fn, ms);
				unrefTimer(t);
				return t;
			});
		this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
		this.random = options.random ?? Math.random;
		this.delayMs = this.retryDelayMs;
	}

	/** Opens the stream, with no last event id. */
	start(): void {
		if (this.started || this.done) {
			return;
		}
		this.started = true;
		this.connect();
	}

	/** Stops everything. No callback of the options is called after it. */
	close(): void {
		if (this.done) {
			return;
		}
		this.done = true;
		this.release();
	}

	private connect(): void {
		const attempt = {};
		this.attempt = attempt;
		const whileCurrent =
			<A extends unknown[]>(fn: (...args: A) => void) =>
			(...args: A) => {
				if (this.attempt === attempt) {
					fn(...args);
				}
			};
		let handle: { close(): void };
		try {
			handle = this.options.open(this.lastEventId, {
				onOpen: whileCurrent(() => this.opened()),
				onData: whileCurrent((chunk: string) => this.received(chunk)),
				onRefused: whileCurrent((status: number) => this.refused(status)),
				onClose: whileCurrent((reason: string) => this.retry(reason)),
			});
		} catch (error) {
			if (this.attempt === attempt) {
				this.retry(error instanceof Error ? error.message : String(error));
			}
			return;
		}
		// The sink may have been told the outcome before `open` returned.
		if (this.attempt === attempt) {
			this.handle = handle;
		} else {
			handle.close();
		}
	}

	/** Ends the current attempt, if there is one, and stops both timers. */
	private release(): void {
		this.attempt = undefined;
		this.isOpen = false;
		for (const timer of [this.retryTimer, this.idleTimer]) {
			if (timer !== undefined) {
				this.clearTimer(timer);
			}
		}
		this.retryTimer = this.idleTimer = undefined;
		const handle = this.handle;
		this.handle = undefined;
		handle?.close();
	}

	private opened(): void {
		if (this.isOpen) {
			return;
		}
		this.isOpen = true;
		this.openedAt = this.now();
		this.line = '';
		this.lineBytes = this.blockBytes = 0;
		this.blockId = this.blockEvent = this.blockData = undefined;
		this.watchForSilence();
		if (this.failures > 0) {
			this.failures = 0;
			this.options.logger.info(`Chat stream for ${this.options.label} is open again`);
		}
		this.count('stream_opened');
	}

	private watchForSilence(): void {
		if (this.idleTimer !== undefined) {
			this.clearTimer(this.idleTimer);
		}
		this.idleTimer = this.setTimer(() => {
			this.idleTimer = undefined;
			this.retry(`no data for ${this.idleTimeoutMs} ms`);
		}, this.idleTimeoutMs);
	}

	private refused(status: number): void {
		if (status === 404 || status === 409) {
			this.end(`HTTP ${status}`);
		} else {
			this.retry(`HTTP ${status}`);
		}
	}

	/** The attempt is over and the stream is not: a drop when it was open, otherwise an attempt that did not open. */
	private retry(reason: string): void {
		const dropped = this.isOpen;
		if (dropped && this.now() - this.openedAt >= STABLE_OPEN_MS) {
			this.delayMs = this.retryDelayMs;
		}
		this.release();
		const waitMs = Math.round(this.delayMs * (1 + MAX_JITTER * this.random()));
		this.delayMs = Math.min(this.delayMs * 2, this.maxRetryDelayMs);
		this.retryTimer = this.setTimer(() => {
			this.retryTimer = undefined;
			this.connect();
		}, waitMs);
		if (this.failures++ === 0) {
			this.options.logger.warn(`Chat stream for ${this.options.label} ${dropped ? 'dropped' : 'did not open'}: ${reason}`);
		}
		this.count(dropped ? 'stream_dropped' : 'stream_failed');
	}

	private end(reason: string): void {
		this.done = true;
		this.release();
		this.options.logger.info(`Chat stream for ${this.options.label} ended: ${reason}`);
		this.count('stream_ended');
	}

	private received(chunk: string): void {
		if (!this.isOpen) {
			return;
		}
		this.watchForSilence();
		const attempt = this.attempt;
		let from = 0;
		for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', from)) {
			const rest = chunk.slice(from, end);
			const line = this.line + rest;
			this.blockBytes += this.lineBytes + utf8.encode(rest).length + 1;
			this.line = '';
			this.lineBytes = 0;
			from = end + 1;
			if (this.blockBytes > this.maxFrameBytes) {
				this.broken();
				return;
			}
			this.takeLine(line.endsWith('\r') ? line.slice(0, -1) : line);
			// An `end` event, or a handler that closed the stream.
			if (this.attempt !== attempt) {
				return;
			}
		}
		const rest = chunk.slice(from);
		this.line += rest;
		this.lineBytes += utf8.encode(rest).length;
		if (this.blockBytes + this.lineBytes > this.maxFrameBytes) {
			this.broken();
		}
	}

	private broken(): void {
		// With its id the stream resumes after the block: without, the server would send the same block again.
		this.lastEventId = this.blockId || this.lastEventId;
		this.retry(`a block is longer than ${this.maxFrameBytes} bytes`);
	}

	private takeLine(line: string): void {
		if (line === '') {
			this.endBlock();
			return;
		}
		// A comment starts with the colon: its field name is empty, which is no field.
		const colon = line.indexOf(':');
		const field = colon === -1 ? line : line.slice(0, colon);
		const value = colon === -1 ? '' : line.slice(colon + (line[colon + 1] === ' ' ? 2 : 1));
		if (field === 'id') {
			this.blockId = value;
		} else if (field === 'event') {
			this.blockEvent = value;
		} else if (field === 'data') {
			this.blockData = this.blockData === undefined ? value : `${this.blockData}\n${value}`;
		}
	}

	private endBlock(): void {
		const { blockId: id, blockEvent: event, blockData: data } = this;
		this.blockId = this.blockEvent = this.blockData = undefined;
		this.blockBytes = 0;
		// Only now, and not at its `id` line: a block cut short by a drop is sent again when the stream resumes.
		if (id !== undefined) {
			this.lastEventId = id || undefined;
		}
		if (data === undefined) {
			return;
		}
		if (event === 'chat') {
			this.deliver(data);
		} else if (event === 'end') {
			this.end(endReason(data));
		}
	}

	private deliver(data: string): void {
		const message = parseChatMessage(data);
		if (message === undefined) {
			if (!this.warnedInvalidFrame) {
				this.warnedInvalidFrame = true;
				this.options.logger.warn(`Chat stream for ${this.options.label}: dropped a chat event that is not a valid message (said once)`);
			}
			this.count('stream_invalid_frame');
			return;
		}
		this.guarded('onMessage', () => this.options.onMessage(message));
	}

	private count(event: ChatStreamEvent): void {
		this.guarded('onEvent', () => this.options.onEvent?.(event));
	}

	/** A callback that throws has no caller here to catch it. What it threw may quote a message, so only its name is logged. */
	private guarded(name: string, callback: () => void): void {
		try {
			callback();
		} catch (error) {
			this.options.logger.warn(
				`Chat stream for ${this.options.label}: ${name} threw ${error instanceof Error ? error.name : typeof error}`,
			);
		}
	}
}

/** The message of a `chat` event with the fields of the contract and no others, or undefined when it is not one. */
function parseChatMessage(data: string): AgentChatMessage | undefined {
	let parsed: {
		id?: unknown;
		text?: unknown;
		from?: { id?: unknown; displayName?: unknown } | null;
		mentionsAgent?: unknown;
		timestamp?: unknown;
	} | null;
	try {
		parsed = JSON.parse(data);
	} catch {
		return undefined;
	}
	const { id, text, from, mentionsAgent, timestamp } = parsed ?? {};
	const senderId = from?.id;
	const displayName = from?.displayName;
	if (
		typeof text !== 'string' ||
		text === '' ||
		typeof senderId !== 'string' ||
		senderId === '' ||
		typeof mentionsAgent !== 'boolean' ||
		typeof timestamp !== 'number' ||
		!Number.isFinite(timestamp) ||
		(id !== undefined && typeof id !== 'string') ||
		(displayName !== undefined && typeof displayName !== 'string')
	) {
		return undefined;
	}
	return {
		...(id !== undefined ? { id } : {}),
		text,
		from: { id: senderId, ...(displayName !== undefined ? { displayName } : {}) },
		mentionsAgent,
		timestamp,
	};
}

/** The reason of an `end` event when it is a short token: nothing else of the event goes to the log. */
function endReason(data: string): string {
	try {
		const reason = (JSON.parse(data) as { reason?: unknown } | null)?.reason;
		if (typeof reason === 'string' && /^[\w-]{1,64}$/.test(reason)) {
			return reason;
		}
	} catch {
		// Falls through: an end without a readable reason is an end all the same.
	}
	return 'no reason given';
}
