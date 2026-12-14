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

// Outbound WebSocket for the Worker runtime: workerd has no `new WebSocket(url)` client, so the
// connection is a fetch() with an Upgrade header. Wrapped behind IWebSocket so the translation core
// stays runtime-agnostic. Kept in its own module (no .wasm imports) so it can be unit-tested.

import { boundErrorText } from '../src/errorFrame';
import type { IWebSocket, OutboundWebSocketOptions } from '../src/translate/runtime';

type Listener = (event: any) => void;

// How long a refused upgrade waits for its response body before it reports the status alone.
const UPGRADE_ERROR_BODY_TIMEOUT_MS = 1_000;

export class WorkerOutboundWebSocket implements IWebSocket {
	private ws?: WebSocket;
	private sendQueue: string[] = [];
	private closedByCaller = false;
	private readonly listeners: Record<string, Listener[]> = { open: [], message: [], error: [], close: [] };
	public readyState = 0; // CONNECTING

	constructor(url: string, options?: OutboundWebSocketOptions) {
		// Defer the connection kick-off by a microtask: the async body of connect() runs synchronously
		// up to its first await, so a synchronous throw (e.g. an invalid header value) would otherwise
		// dispatch error/close before the caller has had a chance to attach listeners, and be lost.
		void Promise.resolve().then(() => this.connect(url, options));
	}

	private async connect(url: string, options?: OutboundWebSocketOptions): Promise<void> {
		try {
			const headers = new Headers({ Upgrade: 'websocket' });
			// Worker authenticates via a header (not the subprotocol) — sending both makes OpenAI reject the
			// connection. A provider key that is not a bearer token (Gemini) goes in its own header, which
			// keeps it out of the subrequest URL.
			if (options?.apiKey) {
				headers.set(options.apiKey.header, options.apiKey.value);
			} else if (options?.bearerToken) {
				headers.set('Authorization', `Bearer ${options.bearerToken}`);
			}
			if (options?.protocols && options.protocols.length > 0) {
				headers.set('Sec-WebSocket-Protocol', options.protocols.join(', '));
			}
			// workerd's fetch-upgrade requires an http(s) scheme, not ws(s).
			const fetchUrl = url.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:');
			const resp = await fetch(fetchUrl, { headers });
			const ws = resp.webSocket;
			if (!ws) {
				// The body names the cause (a bad key or model). It is cut to a bounded length but not redacted: the
				// key goes in a request header, which the providers' error bodies do not echo. A body that does
				// not arrive within UPGRADE_ERROR_BODY_TIMEOUT_MS is not waited for, so the failure is still reported.
				let body = '';
				let bodyTimer: ReturnType<typeof setTimeout> | undefined;
				try {
					body = await Promise.race([
						resp.text(),
						new Promise<string>((resolve) => {
							bodyTimer = setTimeout(() => resolve(''), UPGRADE_ERROR_BODY_TIMEOUT_MS);
						}),
					]);
				} catch {
					// No readable body: the status alone is reported.
				} finally {
					if (bodyTimer !== undefined) clearTimeout(bodyTimer);
				}
				throw new Error(`outbound WebSocket upgrade failed (HTTP ${resp.status})${body ? `: ${boundErrorText(body)}` : ''}`);
			}
			ws.accept();
			this.ws = ws;
			// Don't regress CLOSING (set by a close() that raced the connect) back to OPEN.
			if (!this.closedByCaller) {
				this.readyState = 1; // OPEN
			}
			ws.addEventListener('message', (e) => this.dispatch('message', e));
			ws.addEventListener('close', (e) => {
				this.readyState = 3; // CLOSED
				this.dispatch('close', e);
			});
			ws.addEventListener('error', (e) => this.dispatch('error', e));
			// Drain-then-close by design: sends queued before close() are delivered before the close is
			// issued, so a short-lived session still gets its buffered frames out.
			for (const msg of this.sendQueue) ws.send(msg);
			this.sendQueue = [];
			if (this.closedByCaller) {
				ws.close();
				return;
			}
			this.dispatch('open', {});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.readyState = 3; // CLOSED
			this.dispatch('error', { message });
			this.dispatch('close', { code: 1006, reason: message.slice(0, 123), wasClean: false });
		}
	}

	send(data: string): void {
		if (this.ws) {
			this.ws.send(data);
		} else if (!this.closedByCaller) {
			this.sendQueue.push(data);
		}
	}

	close(code?: number, reason?: string): void {
		if (this.readyState === 3) return; // already CLOSED
		this.closedByCaller = true;
		if (this.readyState < 2) this.readyState = 2; // CLOSING (→ CLOSED on the close event)
		this.ws?.close(code, reason);
	}

	addEventListener(type: string, listener: Listener): void {
		(this.listeners[type] ??= []).push(listener);
	}

	private dispatch(type: string, event: any): void {
		for (const l of this.listeners[type] ?? []) {
			try {
				l(event);
			} catch (err) {
				// A throwing listener must not break the others, but log it so the failure is traceable.
				console.error(`WorkerOutboundWebSocket "${type}" listener threw:`, err);
			}
		}
	}
}
