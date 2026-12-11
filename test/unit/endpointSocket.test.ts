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
 * Tests for the deadline on the socket to a customer endpoint, with the real `ws` client against local servers:
 * what `ws` reports when a pending socket is terminated is the thing under test, so nothing here is mocked.
 */

import net, { type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { openEndpointSocket } from '../../src/agent/endpointSocket';

const ABORTED = 'error: WebSocket was closed before the connection was established';

const cleanups: Array<() => void> = [];

afterEach(() => {
	cleanups.splice(0).forEach((cleanup) => cleanup());
});

/** A TCP server on a free local port that hands each connection to `onConnection`; returns the URL to dial. */
async function tcpServer(onConnection: (socket: net.Socket) => void): Promise<string> {
	const connections: net.Socket[] = [];
	const server = net.createServer((socket) => {
		connections.push(socket);
		socket.on('error', () => undefined);
		onConnection(socket);
	});

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	cleanups.push(() => {
		connections.forEach((socket) => socket.destroy());
		server.close();
	});

	return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
}

/** Dials `url` and resolves, once the socket closes, with what it reported in order and how long that took. */
function dial(url: string, options: { handshakeTimeout?: number }, deadlineMs: number) {
	const onDeadline = vi.fn();
	const started = Date.now();
	const socket = openEndpointSocket(url, options, deadlineMs, onDeadline);
	const events: string[] = [];

	cleanups.push(() => socket.terminate());
	socket.on('open', () => events.push('open'));
	socket.on('error', (error) => events.push(`error: ${error.message}`));

	const closed = new Promise<{ events: string[]; elapsedMs: number }>((resolve) => {
		socket.on('close', (code) => {
			events.push(`close: ${code}`);
			resolve({ events, elapsedMs: Date.now() - started });
		});
	});

	return { socket, onDeadline, closed };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('openEndpointSocket', () => {
	it('ends a dial to an endpoint that accepts the connection and never answers: an error, then the close', async () => {
		const url = await tcpServer(() => undefined);
		const { onDeadline, closed } = dial(url, {}, 200);
		const { events, elapsedMs } = await closed;

		expect(events).toEqual([ABORTED, 'close: 1006']);
		expect(onDeadline).toHaveBeenCalledTimes(1);
		expect(elapsedMs).toBeGreaterThanOrEqual(190);
	});

	it('ends a dial to an endpoint that answers a byte at a time, which an idle timeout never does', async () => {
		const url = await tcpServer((socket) => {
			socket.write('HTTP/1.1 101 Switching Protocols\r\nX-Pad: ');
			const drip = setInterval(() => socket.write('a'), 20);

			socket.on('close', () => clearInterval(drip));
		});
		// `ws`'s handshakeTimeout is shorter than the deadline here, and still does not fire: every byte restarts it.
		const { onDeadline, closed } = dial(url, { handshakeTimeout: 250 }, 500);
		const { events, elapsedMs } = await closed;

		expect(events).toEqual([ABORTED, 'close: 1006']);
		expect(onDeadline).toHaveBeenCalledTimes(1);
		expect(elapsedMs).toBeGreaterThanOrEqual(490);
	});

	it('leaves a socket that opened in time alone when the deadline passes', async () => {
		const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });

		cleanups.push(() => server.close());
		await new Promise((resolve, reject) => {
			server.once('error', reject);
			server.once('listening', resolve);
		});

		const { socket, onDeadline } = dial(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`, {}, 150);

		await new Promise((resolve) => socket.once('open', resolve));
		await wait(250);

		expect(onDeadline).not.toHaveBeenCalled();
		expect(socket.readyState).toBe(WebSocket.OPEN);
	});

	it('drops the deadline when the dial fails before it', async () => {
		// A port nothing listens on: taken from a server that is closed again before the dial.
		const url = await tcpServer(() => undefined);

		cleanups.splice(0).forEach((cleanup) => cleanup());

		const { onDeadline, closed } = dial(url, {}, 150);
		const { events } = await closed;

		await wait(250);

		expect(events).toHaveLength(2);
		expect(events[0]).toMatch(/^error: .*ECONNREFUSED/);
		expect(events[1]).toBe('close: 1006');
		expect(onDeadline).not.toHaveBeenCalled();
	});
});
