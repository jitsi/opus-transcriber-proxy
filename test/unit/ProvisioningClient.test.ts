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

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, vi } from 'vitest';
import { ProvisioningClient, ProvisioningResponse, conferenceRoute, type ChatStreamSink } from '../../src/agent/ProvisioningClient';

type Reply = ProvisioningResponse | Error;

/** A chat stream sink that writes down what it is told, in order. */
function recordingSink() {
	const events: string[] = [];
	const sink: ChatStreamSink = {
		onOpen: () => events.push('open'),
		onData: (chunk) => events.push(`data ${chunk}`),
		onRefused: (status, body) => events.push(`refused ${status} ${body}`),
		onClose: (reason) => events.push(`close ${reason}`),
	};
	return { events, sink };
}

function client(replies: Reply[]) {
	const calls: Array<{ method: string; path: string; body?: string; ownConnection?: boolean }> = [];
	const request = vi.fn(async (method: 'GET' | 'POST', path: string, body?: string, ownConnection?: boolean) => {
		calls.push({ method, path, body, ownConnection });
		const next = replies.shift();
		if (next instanceof Error) {
			throw next;
		}
		return next ?? { status: 200, body: '' };
	});
	const logger = { info: vi.fn(), warn: vi.fn() };
	const onReportGivenUp = vi.fn();
	const c = new ProvisioningClient({ url: 'http://prosody:5280/voice-agent', token: 't', logger, request, retryDelayMs: 0, onReportGivenUp });
	return { c, request, calls, logger, onReportGivenUp };
}

describe('conferenceRoute', () => {
	it('reads tenant and room from a MUC JID, lower-cased, the room decoded as jitsi-meet spells its own', () => {
		expect(conferenceRoute('[Acme]Room1@conference.stage.8x8.vc')).toEqual({ tenant: 'acme', room: 'room1' });
		expect(conferenceRoute(' standup@conference.meet.jitsi ')).toEqual({ room: 'standup' });
		expect(conferenceRoute('team%20sync@conference.meet.jitsi')).toEqual({ room: 'team sync' });
		expect(conferenceRoute('caf%c3%a9@conference.meet.jitsi')).toEqual({ room: 'caf\u00e9' });
		expect(conferenceRoute('a%2fb@conference.meet.jitsi')).toEqual({ room: 'a/b' });
		expect(conferenceRoute('100%@conference.meet.jitsi')).toEqual({ room: '100%' });
	});

	it('reads the public form too', () => {
		expect(conferenceRoute('Acme/Room1')).toEqual({ tenant: 'acme', room: 'room1' });
		expect(conferenceRoute('/standup/')).toEqual({ room: 'standup' });
		expect(conferenceRoute('acme/Team Sync')).toEqual({ tenant: 'acme', room: 'team sync' });
	});

	it('refuses what is not one tenant and one room', () => {
		expect(() => conferenceRoute('[acme]@conference.x')).toThrow(/does not name one room/);
		expect(() => conferenceRoute('a/b/c')).toThrow(/does not name one room/);
		expect(() => conferenceRoute('[]room@conference.x')).toThrow(/does not name a tenant/);
		expect(() => conferenceRoute('../voice-agent')).toThrow(/does not name a tenant/);
		expect(() => conferenceRoute('')).toThrow(/does not name one room/);
	});
});

describe('ProvisioningClient with haproxy routing', () => {
	function routed(replies: Reply[], url = 'https://signal-api-meet-stage-8x8.jitsi.net/voice-agent') {
		const calls: Array<{ method: string; path: string }> = [];
		const request = vi.fn(async (method: 'GET' | 'POST', path: string) => {
			calls.push({ method, path });
			return replies.shift() ?? { status: 200, body: '' };
		});
		const c = new ProvisioningClient({ url, routing: 'haproxy', token: 't', logger: { info: vi.fn(), warn: vi.fn() }, request, retryDelayMs: 0 });
		return { c, calls };
	}

	it('puts the tenant before the base path and the room in the query, for dial and status', async () => {
		const { c, calls } = routed([{ status: 200, body: JSON.stringify({ endpoint: { url: 'wss://bot.example/ws' } }) }, { status: 200, body: '' }]);
		await c.dialConfig('[acme]room1@conference.stage.8x8.vc', 'agent-1');
		await c.report('[acme]room1@conference.stage.8x8.vc', 'agent-1', 'active');
		expect(calls[0].path).toBe('/acme/voice-agent/dial?conference=%5Bacme%5Droom1%40conference.stage.8x8.vc&agentId=agent-1&room=room1');
		expect(calls[1].path).toBe('/acme/voice-agent/status?room=room1');
	});

	it('has no tenant prefix for a plain room and keeps a deeper base path', async () => {
		const { c, calls } = routed([{ status: 200, body: '' }], 'https://gateway.example/v1/voice-agent');
		await c.report('standup@conference.meet.jitsi', 'agent-1', 'ended');
		expect(calls[0].path).toBe('/v1/voice-agent/status?room=standup');
	});

	it('spells the room as jitsi-meet spells its own ?room=: decoded, lower-cased, form-encoded', async () => {
		const ok = { status: 200, body: '' };
		const { c, calls } = routed([ok, ok, ok, ok, ok, ok, ok]);
		await c.report('[acme]room(1)@conference.stage.8x8.vc', 'agent-1', 'ended');
		await c.report('team%20sync@conference.meet.jitsi', 'agent-1', 'ended');
		await c.report('Team Sync', 'agent-1', 'ended');
		await c.report('caf%c3%a9@conference.meet.jitsi', 'agent-1', 'ended');
		await c.report('a%2bb@conference.meet.jitsi', 'agent-1', 'ended');
		await c.report('%ef%ac%81le@conference.meet.jitsi', 'agent-1', 'ended');
		await c.report('100%@conference.meet.jitsi', 'agent-1', 'ended');
		expect(calls.map((call) => call.path)).toEqual([
			'/acme/voice-agent/status?room=room%281%29',
			'/voice-agent/status?room=team+sync',
			'/voice-agent/status?room=team+sync',
			'/voice-agent/status?room=caf%C3%A9',
			'/voice-agent/status?room=a%2Bb',
			'/voice-agent/status?room=file',
			'/voice-agent/status?room=100%25',
		]);
	});

	it('does not read the conference under direct routing', async () => {
		const calls: string[] = [];
		const request = vi.fn(async (_method: string, path: string) => {
			calls.push(path);
			return { status: 200, body: '' };
		});
		const c = new ProvisioningClient({ url: 'https://prosody.example/voice-agent', logger: { info: vi.fn(), warn: vi.fn() }, request, retryDelayMs: 0 });
		await c.report('a/b/c', 'agent-1', 'ended');
		expect(calls).toEqual(['status']);
	});

	it('warns once per report that a breakout room cannot be placed, retries included', async () => {
		const logger = { info: vi.fn(), warn: vi.fn() };
		const replies: ProvisioningResponse[] = [{ status: 503, body: '' }, { status: 503, body: '' }, { status: 200, body: '' }];
		const request = vi.fn(async () => replies.shift() ?? { status: 200, body: '' });
		const c = new ProvisioningClient({ url: 'https://signal-api.example/voice-agent', routing: 'haproxy', logger, request, retryDelayMs: 0 });
		await c.report('6f1c-breakout@breakout.stage.8x8.vc', 'agent-1', 'ended');
		expect(request).toHaveBeenCalledTimes(3);
		expect(logger.warn.mock.calls.filter((call) => /cannot place breakout room/.test(String(call[0])))).toHaveLength(1);
	});

	it('keeps a hostile tenant inside one path segment', async () => {
		const { c, calls } = routed([{ status: 200, body: '' }]);
		await c.report('[a/../b?x#y]room@conference.x', 'agent-1', 'ended');
		expect(calls[0].path).toBe('/a%2F..%2Fb%3Fx%23y/voice-agent/status?room=room');
	});

	it('gives up at once, without a request, on a conference it cannot route', async () => {
		const logger = { info: vi.fn(), warn: vi.fn() };
		const onReportGivenUp = vi.fn();
		const request = vi.fn(async () => ({ status: 200, body: '' }));
		const c = new ProvisioningClient({ url: 'https://signal-api.example/voice-agent', routing: 'haproxy', logger, request, retryDelayMs: 0, onReportGivenUp });
		await c.report('[acme]@conference.x', 'agent-1', 'active');
		expect(request).not.toHaveBeenCalled();
		expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/cannot be routed/));
		expect(onReportGivenUp).toHaveBeenCalledWith('active');
		expect(await c.fetchDialConfig('a/b/c', 'agent-1')).toEqual({ status: 'unroutable', reason: expect.stringMatching(/does not name one room/) });
		expect(request).not.toHaveBeenCalled();
		expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Dial config fetch for agent agent-1 cannot be routed/));
	});

	it('tells a 404 for the room from one for the agent: a misrouted dial is retryable, a misrouted report gives up with the path logged', async () => {
		const logger = { info: vi.fn(), warn: vi.fn() };
		const onReportGivenUp = vi.fn();
		const roomNotFound = { status: 404, body: JSON.stringify({ error: 'Room not found' }) };
		const agentNotFound = { status: 404, body: JSON.stringify({ error: 'Agent not found' }) };
		const replies = [roomNotFound, roomNotFound, agentNotFound];
		const request = vi.fn(async () => replies.shift() ?? { status: 200, body: '' });
		const c = new ProvisioningClient({ url: 'https://signal-api.example/voice-agent', routing: 'haproxy', logger, request, retryDelayMs: 0, onReportGivenUp });
		expect(await c.fetchDialConfig('[acme]room1@conference.x', 'agent-1')).toEqual({ status: 'unavailable', reason: expect.stringMatching(/does not know the room/) });
		await c.report('[acme]room1@conference.x', 'agent-1', 'active');
		expect(request).toHaveBeenCalledTimes(2);
		expect(onReportGivenUp).toHaveBeenCalledWith('active');
		expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/^agent agent-1 in \[acme\]room1@conference\.x \(active\): \/acme\/voice-agent\/status\?room=room1 answered 404/));
		await c.report('[acme]room1@conference.x', 'agent-1', 'ended');
		expect(onReportGivenUp).toHaveBeenCalledTimes(1);
		expect(logger.info).toHaveBeenCalledWith(expect.stringMatching(/agent no longer exists/));
	});

	it('leaves a 404 without a readable body as the agent being gone under haproxy routing', async () => {
		const logger = { info: vi.fn(), warn: vi.fn() };
		const request = vi.fn(async () => ({ status: 404, body: 'not found' }));
		const c = new ProvisioningClient({ url: 'https://signal-api.example/voice-agent', routing: 'haproxy', logger, request, retryDelayMs: 0 });
		expect(await c.fetchDialConfig('room1@conference.x', 'agent-1')).toEqual({ status: 'gone' });
		expect(logger.warn).not.toHaveBeenCalled();
	});

	it('leaves a 404 as the agent being gone under direct routing, whatever the body says', async () => {
		const logger = { info: vi.fn(), warn: vi.fn() };
		const request = vi.fn(async () => ({ status: 404, body: JSON.stringify({ error: 'Room not found' }) }));
		const c = new ProvisioningClient({ url: 'https://prosody.example/voice-agent', logger, request, retryDelayMs: 0 });
		expect(await c.fetchDialConfig('room1@conference.x', 'agent-1')).toEqual({ status: 'gone' });
		expect(logger.warn).not.toHaveBeenCalled();
	});

	it('routes a chat post like a status report and a chat stream like a dial', async () => {
		const posts: Array<{ method: string; path: string }> = [];
		const streams: string[] = [];
		const c = new ProvisioningClient({
			url: 'https://signal-api-meet-stage-8x8.jitsi.net/voice-agent',
			routing: 'haproxy',
			logger: { info: vi.fn(), warn: vi.fn() },
			request: async (method, path) => {
				posts.push({ method, path });
				return { status: 200, body: '' };
			},
			stream: (path) => {
				streams.push(path);
				return { close: () => undefined };
			},
		});
		await c.postChat('[acme]room1@conference.stage.8x8.vc', 'agent-1', 'On it.');
		c.openChatStream('[acme]room1@conference.stage.8x8.vc', 'agent-1', undefined, recordingSink().sink);
		expect(posts).toEqual([{ method: 'POST', path: '/acme/voice-agent/chat?room=room1' }]);
		expect(streams).toEqual(['/acme/voice-agent/chat?conference=%5Bacme%5Droom1%40conference.stage.8x8.vc&agentId=agent-1&room=room1']);
	});

	it('does not say again for the chat routes that a breakout room cannot be placed', async () => {
		const logger = { info: vi.fn(), warn: vi.fn() };
		const request = vi.fn(async () => ({ status: 200, body: '' }));
		const stream = vi.fn(() => ({ close: () => undefined }));
		const c = new ProvisioningClient({ url: 'https://signal-api.example/voice-agent', routing: 'haproxy', logger, request, stream });
		await c.postChat('6f1c-breakout@breakout.stage.8x8.vc', 'agent-1', 'On it.');
		c.openChatStream('6f1c-breakout@breakout.stage.8x8.vc', 'agent-1', undefined, recordingSink().sink);
		expect(request).toHaveBeenCalledWith('POST', '/voice-agent/chat?room=6f1c-breakout', expect.any(String), true);
		expect(stream).toHaveBeenCalledTimes(1);
		expect(logger.warn).not.toHaveBeenCalled();
	});

	it('fails a chat post and ends a chat stream for a conference it cannot route, without a request', async () => {
		const logger = { info: vi.fn(), warn: vi.fn() };
		const request = vi.fn(async () => ({ status: 200, body: '' }));
		const stream = vi.fn(() => ({ close: () => undefined }));
		const c = new ProvisioningClient({ url: 'https://signal-api.example/voice-agent', routing: 'haproxy', logger, request, stream });
		expect(await c.postChat('a/b/c', 'agent-1', 'On it.')).toEqual({ status: 'failed', reason: expect.stringMatching(/^conference cannot be routed: .* does not name one room$/) });
		expect(logger.warn).not.toHaveBeenCalled();

		const { events, sink } = recordingSink();
		c.openChatStream('a/b/c', 'agent-1', undefined, sink);
		expect(logger.warn.mock.calls).toEqual([[expect.stringMatching(/^Chat stream for agent agent-1 cannot be routed: .* does not name one room$/)]]);
		// Not before the caller has the handle.
		expect(events).toEqual([]);
		await vi.waitFor(() => expect(events).toEqual(['refused 404 ']));

		const closed = recordingSink();
		c.openChatStream('a/b/c', 'agent-1', undefined, closed.sink).close();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(closed.events).toEqual([]);
		expect(request).not.toHaveBeenCalled();
		expect(stream).not.toHaveBeenCalled();
	});

	it('resolves the routed path on the API origin and keeps the Host override, over a real socket', async () => {
		const seen: Array<{ url?: string; host?: string }> = [];
		const server = http.createServer((req, res) => {
			seen.push({ url: req.url, host: req.headers.host });
			res.statusCode = 200;
			res.end('');
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const port = (server.address() as AddressInfo).port;
		try {
			const logger = { info: vi.fn(), warn: vi.fn() };
			const viaHaproxy = new ProvisioningClient({ url: `http://127.0.0.1:${port}/voice-agent/`, routing: 'haproxy', host: 'signal-api.example', token: 't', logger, retryDelayMs: 0 });
			await viaHaproxy.report('[acme]room1@conference.x', 'agent-1', 'active');
			const direct = new ProvisioningClient({ url: `http://127.0.0.1:${port}/v1/voice-agent/`, token: 't', logger, retryDelayMs: 0 });
			await direct.report('room1@conference.x', 'agent-1', 'active');
			expect(seen).toEqual([
				{ url: '/acme/voice-agent/status?room=room1', host: 'signal-api.example' },
				{ url: '/v1/voice-agent/status', host: `127.0.0.1:${port}` },
			]);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it('sends each chat post on a connection of its own, over a real socket', async () => {
		const seen: Array<{ url?: string; connection?: string; socket: unknown }> = [];
		const server = http.createServer((req, res) => {
			seen.push({ url: req.url, connection: req.headers.connection, socket: req.socket });
			res.statusCode = 200;
			res.end('{}');
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const port = (server.address() as AddressInfo).port;
		try {
			const logger = { info: vi.fn(), warn: vi.fn() };
			const c = new ProvisioningClient({ url: `http://127.0.0.1:${port}/voice-agent`, token: 't', logger, retryDelayMs: 0 });
			await c.report('room1@conference.x', 'agent-1', 'active');
			expect(await c.postChat('room1@conference.x', 'agent-1', 'On it.')).toEqual({ status: 'posted' });
			expect(await c.postChat('room1@conference.x', 'agent-1', 'Done.')).toEqual({ status: 'posted' });
			expect(seen.map(({ url }) => url)).toEqual(['/voice-agent/status', '/voice-agent/chat', '/voice-agent/chat']);
			// Not the connection that the report left open, and not one another's.
			expect(seen.slice(1).map(({ connection }) => connection)).toEqual(['close', 'close']);
			expect(new Set(seen.map(({ socket }) => socket)).size).toBe(3);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it('holds a chat stream open past the deadline of a request and reports every other outcome, over a real socket', async () => {
		const seen: Array<{ url?: string; host?: string; accept?: string; authorization?: string; lastEventId?: string | string[] }> = [];
		const streams = new Map<string, http.ServerResponse>();
		const gone: string[] = [];
		const server = http.createServer((req, res) => {
			const agentId = new URL(req.url ?? '', 'http://relay').searchParams.get('agentId') ?? '';
			seen.push({ url: req.url, host: req.headers.host, accept: req.headers.accept, authorization: req.headers.authorization, lastEventId: req.headers['last-event-id'] });
			res.on('close', () => gone.push(agentId));
			if (agentId === 'agent-off') {
				res.writeHead(409, { 'Content-Type': 'application/json' });
				res.end('{"error":"Chat is not on for this agent"}');
			} else if (agentId === 'agent-json') {
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end('{"agents":{}}');
			} else if (agentId === 'agent-html') {
				res.writeHead(502, { 'Content-Type': 'text/html' });
				res.end('x'.repeat(1000));
			} else if (agentId !== 'agent-silent') {
				res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
				res.write(': open\n\n');
				streams.set(agentId, res);
			}
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const port = (server.address() as AddressInfo).port;
		try {
			const logger = { info: vi.fn(), warn: vi.fn() };
			const c = new ProvisioningClient({ url: `http://127.0.0.1:${port}/voice-agent/`, routing: 'haproxy', host: 'signal-api.example', token: 't', logger, timeoutMs: 300, maxBodyBytes: 64 });
			const conference = '[acme]room1@conference.x';
			const body = (events: string[]) => events.filter((event) => event.startsWith('data ')).map((event) => event.slice(5)).join('');
			const rest = (events: string[]) => events.filter((event) => !event.startsWith('data '));

			const held = recordingSink();
			c.openChatStream(conference, 'agent-1', '9f3c2a17-41', held.sink);
			await vi.waitFor(() => expect(body(held.events)).toBe(': open\n\n'));
			expect(held.events[0]).toBe('open');
			expect(seen).toEqual([{
				url: '/acme/voice-agent/chat?conference=%5Bacme%5Droom1%40conference.x&agentId=agent-1&room=room1',
				host: 'signal-api.example', accept: 'text/event-stream', authorization: 'Bearer t', lastEventId: '9f3c2a17-41',
			}]);

			// No answer within the deadline; by then the stream above is older than the deadline too.
			const unanswered = recordingSink();
			c.openChatStream(conference, 'agent-silent', undefined, unanswered.sink);
			await vi.waitFor(() => expect(unanswered.events).toEqual(['close timeout']), { timeout: 3000 });
			expect(seen[1].lastEventId).toBeUndefined();

			// Two writes that cut a character in two.
			const frame = Buffer.from('id: 9f3c2a17-42\nevent: chat\ndata: {"text":"zażółć"}\n\n');
			const cut = frame.indexOf(Buffer.from('ż')) + 1;
			streams.get('agent-1')!.write(frame.subarray(0, cut));
			await new Promise((resolve) => setTimeout(resolve, 50));
			streams.get('agent-1')!.write(frame.subarray(cut));
			await vi.waitFor(() => expect(body(held.events)).toBe(`: open\n\n${frame.toString()}`));
			streams.get('agent-1')!.end();
			await vi.waitFor(() => expect(rest(held.events)).toEqual(['open', 'close closed by the server']));

			for (const [agentId, refusal] of [
				['agent-off', 'refused 409 {"error":"Chat is not on for this agent"}'],
				['agent-json', 'refused 200 {"agents":{}}'],
				['agent-html', `refused 502 ${'x'.repeat(64)}`],
			]) {
				const refused = recordingSink();
				c.openChatStream(conference, agentId, undefined, refused.sink);
				await vi.waitFor(() => expect(refused.events).toEqual([refusal]));
			}

			const stopped = recordingSink();
			const handle = c.openChatStream(conference, 'agent-2', undefined, stopped.sink);
			await vi.waitFor(() => expect(body(stopped.events)).toBe(': open\n\n'));
			handle.close();
			await vi.waitFor(() => expect(gone).toContain('agent-2'));
			expect(rest(stopped.events)).toEqual(['open']);
			expect(rest(held.events)).toEqual(['open', 'close closed by the server']);
			expect(unanswered.events).toEqual(['close timeout']);
			expect(logger.warn).not.toHaveBeenCalled();
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});

describe('ProvisioningClient', () => {
	describe('report', () => {
		it('posts the state with conference, agentId and reason to the status route', async () => {
			const { c, calls } = client([{ status: 200, body: '' }]);
			await c.report('room@muc', 'agent-1', 'failed', 'endpoint refused: HTTP 401');
			expect(calls).toHaveLength(1);
			expect(calls[0].method).toBe('POST');
			expect(calls[0].path).toBe('status');
			expect(JSON.parse(calls[0].body!)).toEqual({ conference: 'room@muc', agentId: 'agent-1', state: 'failed', reason: 'endpoint refused: HTTP 401' });
		});

		it('names the kind of failure in code when it is given one', async () => {
			const { c, calls } = client([]);
			await c.report('room@muc', 'agent-1', 'failed', 'endpoint refused: HTTP 401', 'endpoint_unavailable');
			await c.report('room@muc', 'agent-1', 'ended', 'agent ended');
			expect(JSON.parse(calls[0].body!)).toEqual({
				conference: 'room@muc', agentId: 'agent-1', state: 'failed', reason: 'endpoint refused: HTTP 401', code: 'endpoint_unavailable',
			});
			expect(JSON.parse(calls[1].body!)).toEqual({ conference: 'room@muc', agentId: 'agent-1', state: 'ended', reason: 'agent ended' });
		});

		it('retries a transport error or 5xx with backoff, and gives up after five attempts with the conference in the log', async () => {
			const { c, request, logger, onReportGivenUp } = client([new Error('ECONNREFUSED'), { status: 503, body: '' }, { status: 502, body: '' }, { status: 503, body: '' }, { status: 503, body: '' }]);
			await c.report('room@muc', 'agent-1', 'active');
			expect(request).toHaveBeenCalledTimes(5);
			expect(logger.warn.mock.calls.at(-1)?.[0]).toMatch(/agent-1 in room@muc \(active\) gave up after 5 attempts/);
			expect(onReportGivenUp).toHaveBeenCalledWith('active');
		});

		it('succeeds on a later attempt without giving up', async () => {
			const { c, request, onReportGivenUp } = client([{ status: 503, body: '' }, { status: 503, body: '' }, { status: 200, body: '' }]);
			await c.report('room@muc', 'agent-1', 'ended');
			expect(request).toHaveBeenCalledTimes(3);
			expect(onReportGivenUp).not.toHaveBeenCalled();
		});

		it('treats 404 as the agent being gone and does not retry', async () => {
			const { c, request, logger } = client([{ status: 404, body: '{}' }]);
			await c.report('room@muc', 'agent-1', 'ended');
			expect(request).toHaveBeenCalledTimes(1);
			expect(logger.info).toHaveBeenCalledTimes(1);
		});
	});

	describe('dialConfig', () => {
		it('fetches the endpoint and custom parameters by conference and agent id', async () => {
			const { c, calls } = client([{
				status: 200,
				body: JSON.stringify({ agentId: 'agent-1', endpoint: { url: 'wss://bot.example.com/ws', authorization: 'Bearer k' }, customParameters: { campaign: '42' } }),
			}]);
			const config = await c.dialConfig('room@muc', 'agent-1');
			expect(calls[0]).toEqual({ method: 'GET', path: 'dial?conference=room%40muc&agentId=agent-1', body: undefined });
			expect(config).toEqual({ endpoint: { url: 'wss://bot.example.com/ws', authorization: 'Bearer k' }, customParameters: { campaign: '42' } });
		});

		it('carries the customer-facing room name when the API returns one', async () => {
			const { c } = client([{ status: 200, body: JSON.stringify({ conference: 'acme/room1', endpoint: { url: 'wss://bot.example.com/ws' } }) }]);
			expect(await c.dialConfig('[acme]room1@muc', 'agent-1')).toEqual({ conference: 'acme/room1', endpoint: { url: 'wss://bot.example.com/ws' } });
		});

		it('carries the requested media encoding as given, for the caller to check', async () => {
			const { c } = client([
				{ status: 200, body: JSON.stringify({ endpoint: { url: 'wss://bot.example.com/ws' }, mediaFormat: { encoding: 'audio/pcmu' } }) },
				{ status: 200, body: JSON.stringify({ endpoint: { url: 'wss://bot.example.com/ws' }, mediaFormat: { encoding: 7 } }) },
			]);
			expect((await c.dialConfig('room@muc', 'agent-1'))?.mediaFormat).toEqual({ encoding: 'audio/pcmu' });
			expect((await c.dialConfig('room@muc', 'agent-1'))?.mediaFormat).toBeUndefined();
		});

		it('tells a gone agent from an unavailable API, counting an unusable answer as unavailable', async () => {
			const { c } = client([
				{ status: 404, body: '' },
				{ status: 503, body: '' },
				new Error('ETIMEDOUT'),
				{ status: 200, body: 'not json' },
				{ status: 200, body: JSON.stringify({ endpoint: {} }) },
				{ status: 200, body: JSON.stringify({ endpoint: { url: 'wss://bot.example.com/ws' } }) },
			]);
			expect(await c.fetchDialConfig('room@muc', 'agent-1')).toEqual({ status: 'gone' });
			expect(await c.fetchDialConfig('room@muc', 'agent-1')).toEqual({ status: 'unavailable', reason: 'provisioning API answered 503' });
			expect(await c.fetchDialConfig('room@muc', 'agent-1')).toEqual({ status: 'unavailable', reason: 'provisioning API unreachable: ETIMEDOUT' });
			expect(await c.fetchDialConfig('room@muc', 'agent-1')).toEqual({ status: 'unavailable', reason: 'provisioning API answered without JSON' });
			expect(await c.fetchDialConfig('room@muc', 'agent-1')).toEqual({ status: 'unavailable', reason: 'provisioning API answered without endpoint.url' });
			expect(await c.fetchDialConfig('room@muc', 'agent-1')).toEqual({ status: 'ok', config: { endpoint: { url: 'wss://bot.example.com/ws' } } });
		});

		it('carries the requested fan-in as given, dropping a non-string', async () => {
			const { c } = client([
				{ status: 200, body: JSON.stringify({ endpoint: { url: 'wss://bot.example.com/ws' }, fanIn: 'dominant' }) },
				{ status: 200, body: JSON.stringify({ endpoint: { url: 'wss://bot.example.com/ws' }, fanIn: 3 }) },
			]);
			expect((await c.dialConfig('room@muc', 'agent-1'))?.fanIn).toBe('dominant');
			expect((await c.dialConfig('room@muc', 'agent-1'))?.fanIn).toBeUndefined();
		});

		it('carries the mix options as given, unchecked, and nothing for none', async () => {
			const endpoint = { url: 'wss://bot.example.com/ws' };
			const { c } = client([
				{ status: 200, body: JSON.stringify({ endpoint, fanIn: 'mix', mix: { bufferMs: 80, later: true } }) },
				{ status: 200, body: JSON.stringify({ endpoint, fanIn: 'mix', mix: 'loud' }) },
				{ status: 200, body: JSON.stringify({ endpoint, fanIn: 'mix', mix: null }) },
				{ status: 200, body: JSON.stringify({ endpoint, fanIn: 'mix' }) },
			]);
			expect((await c.dialConfig('room@muc', 'agent-1'))?.mix).toEqual({ bufferMs: 80, later: true });
			// Not an object: carried all the same, so that the dial resolution refuses it rather than ignore it.
			expect((await c.dialConfig('room@muc', 'agent-1'))?.mix).toBe('loud');
			expect(await c.dialConfig('room@muc', 'agent-1')).not.toHaveProperty('mix');
			expect(await c.dialConfig('room@muc', 'agent-1')).not.toHaveProperty('mix');
		});

		it('says that the agent was invited with chat only when the API says exactly that', async () => {
			const endpoint = { url: 'wss://bot.example.com/ws' };
			const { c } = client([
				{ status: 200, body: JSON.stringify({ endpoint, chat: true }) },
				{ status: 200, body: JSON.stringify({ endpoint, chat: 'true' }) },
				{ status: 200, body: JSON.stringify({ endpoint, chat: 1 }) },
				{ status: 200, body: JSON.stringify({ endpoint, chat: false }) },
				{ status: 200, body: JSON.stringify({ endpoint }) },
			]);
			expect(await c.dialConfig('room@muc', 'agent-1')).toEqual({ endpoint, chat: true });
			for (let i = 0; i < 4; i++) {
				expect(await c.dialConfig('room@muc', 'agent-1')).not.toHaveProperty('chat');
			}
		});

		it('never passes on a room name that is an XMPP address', async () => {
			const { c } = client([{ status: 200, body: JSON.stringify({ conference: 'room1@conference.example.com', endpoint: { url: 'wss://bot.example.com/ws' } }) }]);
			expect((await c.dialConfig('room1@conference.example.com', 'agent-1'))?.conference).toBeUndefined();
		});

		it('omits an absent authorization and non-object custom parameters', async () => {
			const { c } = client([{ status: 200, body: JSON.stringify({ endpoint: { url: 'wss://bot.example.com/ws' }, customParameters: 'nope' }) }]);
			expect(await c.dialConfig('room@muc', 'agent-1')).toEqual({ endpoint: { url: 'wss://bot.example.com/ws' } });
		});

		it('returns undefined for a gone agent, a failed fetch, or a malformed body', async () => {
			const { c, logger } = client([{ status: 404, body: '' }, new Error('ECONNREFUSED'), { status: 500, body: '' }, { status: 200, body: 'not json' }, { status: 200, body: '{"endpoint":{}}' }]);
			for (let i = 0; i < 5; i++) {
				expect(await c.dialConfig('room@muc', 'agent-1')).toBeUndefined();
			}
			expect(logger.info).toHaveBeenCalledTimes(1);
			expect(logger.warn).toHaveBeenCalledTimes(4);
		});
	});

	describe('postChat', () => {
		it('posts the text to the chat route, with the message it replies to when there is one, and returns the new message id', async () => {
			const { c, calls, logger } = client([
				{ status: 200, body: JSON.stringify({ agentId: 'agent-1', id: 'm-9001' }) },
				{ status: 200, body: JSON.stringify({ agentId: 'agent-1', id: 'm-9002' }) },
			]);
			expect(await c.postChat('room@muc', 'agent-1', 'On it.')).toEqual({ status: 'posted', id: 'm-9001' });
			expect(await c.postChat('room@muc', 'agent-1', 'We decided to ship.', 'm-8841')).toEqual({ status: 'posted', id: 'm-9002' });
			expect(calls.map(({ method, path, ownConnection }) => ({ method, path, ownConnection }))).toEqual([
				{ method: 'POST', path: 'chat', ownConnection: true },
				{ method: 'POST', path: 'chat', ownConnection: true },
			]);
			expect(JSON.parse(calls[0].body!)).toEqual({ conference: 'room@muc', agentId: 'agent-1', text: 'On it.' });
			expect(JSON.parse(calls[1].body!)).toEqual({ conference: 'room@muc', agentId: 'agent-1', text: 'We decided to ship.', inReplyTo: 'm-8841' });
			expect(logger.info).not.toHaveBeenCalled();
			expect(logger.warn).not.toHaveBeenCalled();
		});

		it('counts any 2xx as posted, without an id when the answer has none to read', async () => {
			const { c } = client([{ status: 204, body: '' }, { status: 200, body: 'not json' }, { status: 200, body: 'null' }, { status: 200, body: '{"id":7}' }, { status: 201, body: '{"id":""}' }]);
			for (let i = 0; i < 5; i++) {
				const result = await c.postChat('room@muc', 'agent-1', 'On it.');
				expect(result).toEqual({ status: 'posted' });
				expect(result).not.toHaveProperty('id');
			}
		});

		it('is refused by any other answer below 500 except 429, and is not tried again', async () => {
			const statuses = [400, 401, 403, 404, 409, 413, 302];
			const { c, request, logger } = client(statuses.map((status) => ({ status, body: JSON.stringify({ error: 'Missing or invalid text' }) })));
			for (const status of statuses) {
				expect(await c.postChat('room@muc', 'agent-1', 'On it.')).toEqual({ status: 'refused', httpStatus: status });
			}
			expect(request).toHaveBeenCalledTimes(statuses.length);
			expect(logger.info).not.toHaveBeenCalled();
			expect(logger.warn).not.toHaveBeenCalled();
		});

		it('fails on no answer, a 5xx or a 429, is not tried again, and gives a reason that never holds the text', async () => {
			const text = 'the launch date is a secret';
			const echo = JSON.stringify({ error: `cannot post "${text}"` });
			const { c, request, logger } = client([
				new Error('socket hang up'),
				{ status: 500, body: echo },
				{ status: 502, body: echo },
				{ status: 503, body: echo },
				{ status: 504, body: echo },
				{ status: 429, body: echo },
			]);
			const results = [];
			for (let i = 0; i < 6; i++) {
				results.push(await c.postChat('room@muc', 'agent-1', text, 'm-8841'));
			}
			expect(results).toEqual([
				{ status: 'failed', reason: 'provisioning API unreachable: socket hang up' },
				{ status: 'failed', reason: 'provisioning API answered 500' },
				{ status: 'failed', reason: 'provisioning API answered 502' },
				{ status: 'failed', reason: 'provisioning API answered 503' },
				{ status: 'failed', reason: 'provisioning API answered 504' },
				{ status: 'failed', reason: 'provisioning API answered 429' },
			]);
			expect(request).toHaveBeenCalledTimes(6);
			expect(JSON.stringify(results)).not.toContain('secret');
			expect(logger.info).not.toHaveBeenCalled();
			expect(logger.warn).not.toHaveBeenCalled();
		});
	});

	describe('openChatStream', () => {
		function streaming(options: { token?: string; host?: string } = { token: 't' }) {
			const opened: Array<{ path: string; headers: Record<string, string>; sink: ChatStreamSink; close: ReturnType<typeof vi.fn> }> = [];
			const logger = { info: vi.fn(), warn: vi.fn() };
			const c = new ProvisioningClient({
				url: 'http://prosody:5280/voice-agent',
				logger,
				stream: (path, headers, sink) => {
					const close = vi.fn();
					opened.push({ path, headers, sink, close });
					return { close };
				},
				...options,
			});
			return { c, opened, logger };
		}

		it('opens the chat route by conference and agent id as an event stream, with the bearer', () => {
			const { c, opened, logger } = streaming();
			c.openChatStream('room@muc', 'agent-1', undefined, recordingSink().sink);
			expect(opened).toHaveLength(1);
			expect(opened[0].path).toBe('chat?conference=room%40muc&agentId=agent-1');
			expect(opened[0].headers).toEqual({ Accept: 'text/event-stream', Authorization: 'Bearer t' });
			expect(logger.info).not.toHaveBeenCalled();
			expect(logger.warn).not.toHaveBeenCalled();
		});

		it('sends the Host override and the last event id when it has them, and no bearer when it has none', () => {
			const { c, opened } = streaming({ host: 'signal-api.example' });
			c.openChatStream('room@muc', 'agent-1', '9f3c2a17-41', recordingSink().sink);
			expect(opened[0].headers).toEqual({ Accept: 'text/event-stream', Host: 'signal-api.example', 'Last-Event-ID': '9f3c2a17-41' });
		});

		it('leaves out a last event id that is not a short visible token', () => {
			const { c, opened } = streaming();
			for (const id of ['', 'two words', 'caf\u00e9', 'a\rb', '\u{1f44b}', 'x'.repeat(129)]) {
				c.openChatStream('room@muc', 'agent-1', id, recordingSink().sink);
				expect(opened.at(-1)!.headers, JSON.stringify(id)).not.toHaveProperty('Last-Event-ID');
			}
			c.openChatStream('room@muc', 'agent-1', 'x'.repeat(128), recordingSink().sink);
			expect(opened.at(-1)!.headers['Last-Event-ID']).toBe('x'.repeat(128));
		});

		it('hands the sink to the transport as it is, and the handle of the transport to the caller', () => {
			const { c, opened } = streaming();
			const { events, sink } = recordingSink();
			const handle = c.openChatStream('room@muc', 'agent-1', undefined, sink);
			expect(opened[0].sink).toBe(sink);
			opened[0].sink.onOpen();
			opened[0].sink.onData(': open\n\n');
			opened[0].sink.onClose('closed by the server');
			expect(events).toEqual(['open', 'data : open\n\n', 'close closed by the server']);
			expect(opened[0].close).not.toHaveBeenCalled();
			handle.close();
			expect(opened[0].close).toHaveBeenCalledTimes(1);
		});
	});

	it('does nothing when no url is configured', async () => {
		const request = vi.fn(async () => ({ status: 200, body: '' }));
		const c = new ProvisioningClient({ url: '', logger: { info: vi.fn(), warn: vi.fn() }, request });
		expect(c.enabled).toBe(false);
		await c.report('room@muc', 'agent-1', 'active');
		expect(await c.dialConfig('room@muc', 'agent-1')).toBeUndefined();
		expect(request).not.toHaveBeenCalled();
	});

	it('has no chat when no url is configured: a post fails and a stream is answered 404, without a request', async () => {
		const logger = { info: vi.fn(), warn: vi.fn() };
		const request = vi.fn(async () => ({ status: 200, body: '' }));
		const stream = vi.fn(() => ({ close: () => undefined }));
		const c = new ProvisioningClient({ url: '', logger, request, stream });
		expect(await c.postChat('room@muc', 'agent-1', 'On it.')).toEqual({ status: 'failed', reason: 'no provisioning API configured' });
		const { events, sink } = recordingSink();
		c.openChatStream('room@muc', 'agent-1', undefined, sink);
		await vi.waitFor(() => expect(events).toEqual(['refused 404 ']));
		expect(request).not.toHaveBeenCalled();
		expect(stream).not.toHaveBeenCalled();
		expect(logger.warn).not.toHaveBeenCalled();
	});
});
