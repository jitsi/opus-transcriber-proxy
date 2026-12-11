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
 * Tests for the /agent SSRF guard: private-range classification, host allowlist and denylist matching, the
 * port list, and the combined resolve-and-check, with the failure code of each refusal. (The lookup is mocked,
 * so a test can tell whether a host name was resolved at all.)
 */

import { describe, it, expect, vi } from 'vitest';
import { lookup } from 'node:dns/promises';
import { assertPublicEndpointHost, endpointPortError, hostAllowed, hostDenied, isPrivateAddress } from '../../src/agent/endpointGuard';

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));

describe('endpointGuard.isPrivateAddress', () => {
	it('flags IPv4 private, loopback, link-local and metadata addresses', () => {
		for (const ip of [ '10.0.0.1', '172.16.5.4', '172.31.255.255', '192.168.1.1', '127.0.0.1',
			'169.254.169.254', '0.0.0.0', '100.64.0.1', '224.0.0.1' ]) {
			expect(isPrivateAddress(ip)).toBe(true);
		}
	});

	it('allows IPv4 public addresses', () => {
		// 203.0.113.0/24 (documentation) is reserved, hence non-public, like the other IANA special-purpose blocks.
		for (const ip of [ '8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1', '192.169.0.1' ]) {
			expect(isPrivateAddress(ip)).toBe(false);
		}
	});

	it('flags IPv6 loopback, unique-local, link-local and site-local', () => {
		for (const ip of [ '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fec0::1' ]) {
			expect(isPrivateAddress(ip)).toBe(true);
		}
	});

	it('classifies IPv4-mapped IPv6 in hex and expanded spellings by the embedded address', () => {
		for (const ip of [ '::ffff:a00:1', '::FFFF:7f00:1', '0:0:0:0:0:ffff:c0a8:101', '::ffff:a9fe:a9fe' ]) {
			expect(isPrivateAddress(ip)).toBe(true);
		}
		for (const ip of [ '::ffff:808:808', '0:0:0:0:0:ffff:5db8:d822' ]) {
			expect(isPrivateAddress(ip)).toBe(false);
		}
	});

	it('classifies IPv4-mapped IPv6 by the embedded address', () => {
		expect(isPrivateAddress('::ffff:10.0.0.1')).toBe(true);
		expect(isPrivateAddress('::ffff:8.8.8.8')).toBe(false);
	});

	it('allows IPv6 public addresses', () => {
		expect(isPrivateAddress('2606:4700:4700::1111')).toBe(false);
	});

	it('flags IPv4 embedded in IPv6 (NAT64, 6to4, Teredo) and the reserved IPv4 blocks', () => {
		expect(isPrivateAddress('64:ff9b::7f00:1')).toBe(true); // NAT64 of 127.0.0.1
		expect(isPrivateAddress('64:ff9b::808:808')).toBe(true); // NAT64 of 8.8.8.8: not a plain public host either
		expect(isPrivateAddress('2002:7f00:1::1')).toBe(true); // 6to4
		expect(isPrivateAddress('2001:0:4136:e378:8000:63bf:3fff:fdd2')).toBe(true); // Teredo
		expect(isPrivateAddress('192.0.0.1')).toBe(true);
		expect(isPrivateAddress('198.18.0.1')).toBe(true);
		expect(isPrivateAddress('192.0.2.1')).toBe(true); // documentation
	});

	it('treats non-IP input as unsafe', () => {
		expect(isPrivateAddress('not-an-ip')).toBe(true);
	});
});

describe('endpointGuard.hostAllowed', () => {
	it('allows any host when the allowlist is empty', () => {
		expect(hostAllowed('anything.example.com', [])).toBe(true);
	});

	it('matches an exact host and its subdomains, with a dot boundary', () => {
		const list = [ 'example.com' ];

		expect(hostAllowed('example.com', list)).toBe(true);
		expect(hostAllowed('agents.example.com', list)).toBe(true);
		expect(hostAllowed('evilexample.com', list)).toBe(false);
		expect(hostAllowed('example.com.attacker.net', list)).toBe(false);
	});

	it('treats a leading dot on an entry as equivalent', () => {
		expect(hostAllowed('agents.example.com', [ '.example.com' ])).toBe(true);
		expect(hostAllowed('example.com', [ '.example.com' ])).toBe(true);
	});
});

describe('endpointGuard.hostDenied', () => {
	it('denies nothing when the list is empty', () => {
		expect(hostDenied('anything.example.com', [])).toBe(false);
	});

	it('matches an exact host and its subdomains, with a dot boundary, as the allowlist does', () => {
		for (const list of [ [ 'example.com' ], [ '.example.com' ] ]) {
			expect(hostDenied('example.com', list)).toBe(true);
			expect(hostDenied('meet.example.com', list)).toBe(true);
			expect(hostDenied('evilexample.com', list)).toBe(false);
			expect(hostDenied('example.com.attacker.net', list)).toBe(false);
		}
	});

	it('matches a host written with a trailing dot or in upper case, which names the same host', () => {
		expect(hostDenied('meet.example.com.', [ 'example.com' ])).toBe(true);
		expect(hostDenied('example.com..', [ 'example.com' ])).toBe(true);
		expect(hostDenied('Meet.Example.COM.', [ '.example.com' ])).toBe(true);
	});

	it('matches a denied address however the URL spells it', () => {
		const hostOf = (url: string) => new URL(url).hostname;

		for (const url of [ 'wss://203.0.113.5/ws', 'wss://[::ffff:203.0.113.5]/ws', 'wss://[::FFFF:cb00:7105]/ws',
			'wss://0xcb.0.113.5/ws', 'wss://3405803781/ws' ]) {
			expect(hostDenied(hostOf(url), [ '203.0.113.5' ]), url).toBe(true);
		}
		expect(hostDenied('203.0.113.5', [ '[::ffff:cb00:7105]' ])).toBe(true);
		expect(hostDenied(hostOf('wss://[2001:DB8:0:0:0:0:0:1]/ws'), [ '[2001:db8::1]' ])).toBe(true);
	});

	it('denies no other address, and matches no address against a name or a name against an address', () => {
		expect(hostDenied('203.0.113.6', [ '203.0.113.5' ])).toBe(false);
		expect(hostDenied('[2001:db8::2]', [ '[2001:db8::1]' ])).toBe(false);
		expect(hostDenied('203.0.113.5', [ 'example.com' ])).toBe(false);
		expect(hostDenied('example.com', [ '203.0.113.5' ])).toBe(false);
	});
});

describe('endpointGuard.endpointPortError', () => {
	const error = (url: string, ports: number[]) => endpointPortError(new URL(url), ports);
	const refused = (port: number) => ({ reason: `Agent endpoint port ${port} is not in the configured port list`, code: 'invalid_config' });

	it('allows every port when the list is empty', () => {
		expect(error('wss://bot.example.com/ws', [])).toBeNull();
		expect(error('wss://bot.example.com:8443/ws', [])).toBeNull();
		expect(error('wss://bot.example.com:1/ws', [])).toBeNull();
	});

	it('counts a URL without a port as 443', () => {
		expect(error('wss://bot.example.com/ws', [ 443 ])).toBeNull();
		expect(error('wss://bot.example.com:443/ws', [ 443 ])).toBeNull();
		expect(error('wss://bot.example.com/ws', [ 8443 ])).toEqual(refused(443));
	});

	it('allows a listed port', () => {
		expect(error('wss://bot.example.com:8443/ws', [ 443, 8443 ])).toBeNull();
	});

	it('refuses a port that is not listed, naming it, as a config the relay may not dial', () => {
		expect(error('wss://bot.example.com:6379/ws', [ 443, 8443 ])).toEqual(refused(6379));
		expect(error('wss://bot.example.com:4430/ws', [ 443 ])).toEqual(refused(4430));
	});

	it('counts a ws:// URL without a port as 80, the port it connects to', () => {
		expect(error('ws://bot.example.com/ws', [ 443 ])).toEqual(refused(80));
		expect(error('ws://bot.example.com/ws', [ 80 ])).toBeNull();
	});
});

describe('endpointGuard.assertPublicEndpointHost', () => {
	const NOT_ALLOWED = { reason: 'Agent endpoint host is not in the configured allowlist', code: 'invalid_config' };
	const NON_PUBLIC = { reason: 'Agent endpoint resolves to a non-public address', code: 'invalid_config' };
	const UNRESOLVED = { reason: 'Agent endpoint host could not be resolved', code: 'endpoint_unavailable' };

	it('rejects an IP-literal endpoint in a private range', async () => {
		expect(await assertPublicEndpointHost('169.254.169.254', [])).toEqual(NON_PUBLIC);
	});

	it('accepts an IP-literal endpoint in a public range', async () => {
		expect(await assertPublicEndpointHost('8.8.8.8', [])).toBeNull();
	});

	it('rejects a host outside the configured allowlist before resolving', async () => {
		expect(await assertPublicEndpointHost('8.8.8.8', [ 'agents.example.com' ])).toEqual(NOT_ALLOWED);
		expect(await assertPublicEndpointHost('other.example.com', [ 'agents.example.com' ])).toEqual(NOT_ALLOWED);
		expect(lookup).not.toHaveBeenCalled();
	});

	it('blocks a private IP by default but allows it when allowPrivate is set (dev opt-in)', async () => {
		expect(await assertPublicEndpointHost('127.0.0.1', [])).toEqual(NON_PUBLIC);
		expect(await assertPublicEndpointHost('127.0.0.1', [], true)).toBeNull();
	});

	it('still enforces the allowlist even when allowPrivate is set', async () => {
		expect(await assertPublicEndpointHost('10.0.0.5', [ 'agents.example.com' ], true)).toEqual(NOT_ALLOWED);
	});

	it('accepts a host name that resolves to public addresses only', async () => {
		vi.mocked(lookup).mockResolvedValue([ { address: '93.184.216.34', family: 4 }, { address: '2606:4700:4700::1111', family: 6 } ] as never);

		expect(await assertPublicEndpointHost('agents.example.com', [])).toBeNull();
	});

	it('rejects a host name with a private address among those it resolves to, as a config the relay may not dial', async () => {
		vi.mocked(lookup).mockResolvedValue([ { address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 } ] as never);

		expect(await assertPublicEndpointHost('agents.example.com', [])).toEqual(NON_PUBLIC);
	});

	it('reports a host name that does not resolve, or resolves to no address, as an endpoint that is unavailable', async () => {
		vi.mocked(lookup).mockRejectedValue(new Error('getaddrinfo ENOTFOUND agents.example.com'));
		expect(await assertPublicEndpointHost('agents.example.com', [])).toEqual(UNRESOLVED);

		vi.mocked(lookup).mockResolvedValue([] as never);
		expect(await assertPublicEndpointHost('agents.example.com', [])).toEqual(UNRESOLVED);
	});

	it('resolves a host name that the allowlist accepts', async () => {
		vi.mocked(lookup).mockResolvedValue([ { address: '93.184.216.34', family: 4 } ] as never);

		expect(await assertPublicEndpointHost('agents.example.com', [ 'example.com' ])).toBeNull();
		expect(lookup).toHaveBeenCalledTimes(1);
	});
});
