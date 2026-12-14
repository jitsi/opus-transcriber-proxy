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

import { type ClientOptions, WebSocket } from 'ws';

/**
 * Opens the WebSocket to a customer endpoint, with one deadline for the whole opening handshake (lookup, TCP and TLS
 * included). `ws`'s own `handshakeTimeout` counts only the time the socket is idle, so an endpoint that answers a byte
 * at a time would hold the dial open for as long as it likes.
 *
 * At the deadline the socket is terminated, which `ws` reports as any aborted handshake: an `error`, then `close`.
 *
 * @param {string} url - The endpoint URL.
 * @param {ClientOptions} options - The `ws` client options.
 * @param {number} deadlineMs - How long the socket has to open.
 * @param {Function} onDeadline - Called at the deadline, before the socket is terminated.
 * @returns {WebSocket}
 */
export function openEndpointSocket(url: string, options: ClientOptions, deadlineMs: number, onDeadline: () => void): WebSocket {
	const socket = new WebSocket(url, options);
	const deadline = setTimeout(() => {
		onDeadline();
		socket.terminate();
	}, deadlineMs);
	const settled = () => clearTimeout(deadline);

	socket.once('open', settled);
	socket.once('close', settled);

	return socket;
}
