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

import { lookup } from 'node:dns/promises';
import ipaddr from 'ipaddr.js';
import type { AgentFailureCode } from './ProvisioningClient';

/**
 * SSRF protection for the customer endpoint the /agent proxy dials out to. The endpoint URL comes from the
 * provisioning API (ultimately the customer), so it must be prevented from targeting internal/link-local/loopback
 * addresses (cloud metadata, internal services, etc.) while still allowing arbitrary PUBLIC customer hosts, the
 * whole point of the feature.
 *
 * This is the pre-dial check, which fails fast with a clear reason. The address actually connected to is checked
 * again by the request-filtering agent on the outbound socket (server.ts), which closes the DNS-rebinding gap: a
 * name that resolves public here and private at connect time.
 *
 * The host deny list and the port list are a deployment's own limits on top of that, checked without a lookup.
 */

/**
 * Whether an IP address literal is in a non-public range. Classified by ipaddr.js, which unwraps IPv4-mapped IPv6
 * and knows the private, loopback, link-local, CGNAT, multicast and reserved blocks of both families, plus the
 * IPv4 embeddings (NAT64, 6to4, Teredo), all of which are treated as non-public.
 *
 * @param {string} ip - The IP address to classify.
 * @returns {boolean}
 */
export function isPrivateAddress(ip: string): boolean {
	let address: ipaddr.IPv4 | ipaddr.IPv6;
	try {
		address = ipaddr.process(ip);
	} catch {
		// Not a valid IP literal: unsafe (callers resolve hostnames before calling this).
		return true;
	}
	return address.range() !== 'unicast';
}

export function hostAllowed(host: string, allowedHosts: string[]): boolean {
	if (allowedHosts.length === 0) {
		return true;
	}

	return allowedHosts.some(entry => {
		const bare = entry.startsWith('.') ? entry.slice(1) : entry;

		return host === bare || host.endsWith(`.${bare}`);
	});
}

/** The address an IP literal names, in one spelling (no URL brackets, IPv4-mapped IPv6 unwrapped), or undefined for a host name. */
function literalAddress(host: string): string | undefined {
	const literal = host.replace(/^\[(.*)\]$/, '$1');

	return ipaddr.isValid(literal) ? ipaddr.process(literal).toString() : undefined;
}

/**
 * Whether a host is on the deny list, which has the allowlist's syntax: an entry matches its host and subdomains.
 * An address entry matches that address however the URL spells it.
 *
 * @param {string} host - The endpoint hostname, as the URL has it.
 * @param {string[]} deniedHosts - The deny list; empty denies nothing.
 * @returns {boolean}
 */
export function hostDenied(host: string, deniedHosts: string[]): boolean {
	if (deniedHosts.length === 0) {
		return false;
	}

	// A trailing dot names the same host, so it must not get past the list.
	const name = host.toLowerCase().replace(/\.+$/, '');
	const address = literalAddress(name);

	if (address !== undefined) {
		return deniedHosts.some(entry => literalAddress(entry.replace(/^\./, '')) === address);
	}

	return hostAllowed(name, deniedHosts);
}

/** Why the guard refuses an endpoint: the wording for the report, and the kind of failure a consumer branches on. */
export interface EndpointRefusal {
	reason: string;
	code: AgentFailureCode;
}

/**
 * Why an endpoint URL's port is refused, or null when it may be used.
 *
 * @param {URL} url - The endpoint URL; without a port it counts as its scheme's default (443 for wss).
 * @param {number[]} allowedPorts - The ports an endpoint may use; empty allows every port.
 * @returns {EndpointRefusal | null}
 */
export function endpointPortError(url: URL, allowedPorts: number[]): EndpointRefusal | null {
	const port = url.port !== '' ? Number(url.port) : url.protocol === 'ws:' ? 80 : 443;

	if (allowedPorts.length === 0 || allowedPorts.includes(port)) {
		return null;
	}

	return { reason: `Agent endpoint port ${port} is not in the configured port list`, code: 'invalid_config' };
}

const NOT_ALLOWED: EndpointRefusal = { reason: 'Agent endpoint host is not in the configured allowlist', code: 'invalid_config' };
const NON_PUBLIC: EndpointRefusal = { reason: 'Agent endpoint resolves to a non-public address', code: 'invalid_config' };
// About the endpoint, not its config: with the private-endpoint opt-in the same host fails at the dial.
const UNRESOLVED: EndpointRefusal = { reason: 'Agent endpoint host could not be resolved', code: 'endpoint_unavailable' };

export async function assertPublicEndpointHost(
		host: string,
		allowedHosts: string[],
		allowPrivate = false): Promise<EndpointRefusal | null> {
	const lower = host.toLowerCase();

	if (!hostAllowed(lower, allowedHosts)) {
		return NOT_ALLOWED;
	}

	if (allowPrivate) {
		return null;
	}

	if (ipaddr.isValid(lower)) {
		return isPrivateAddress(lower) ? NON_PUBLIC : null;
	}

	let addresses: Array<{ address: string; }>;

	try {
		addresses = await lookup(host, { all: true });
	} catch {
		return UNRESOLVED;
	}

	if (addresses.length === 0) {
		return UNRESOLVED;
	}

	return addresses.some(a => isPrivateAddress(a.address)) ? NON_PUBLIC : null;
}
