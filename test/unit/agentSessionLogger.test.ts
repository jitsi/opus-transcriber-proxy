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

import { describe, it, expect, vi } from 'vitest';
import { agentSessionLogger, logSafeId } from '../../src/agent/sessionLogger';

const SESSION_ID = '3f2a9c1e-7b64-4d0a-9e51-0c8d2a6b4f17';

function mockLogger() {
	return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

describe('agentSessionLogger', () => {
	it('puts the agent and the start of the session id before a line at every level', () => {
		const logger = mockLogger();
		const log = agentSessionLogger(logger, 'agent-support', SESSION_ID);

		log.debug('d');
		log.info('i');
		log.warn('w');
		log.error('e');

		expect(logger.debug.mock.calls).toEqual([['[agent-support 3f2a9c1e] d']]);
		expect(logger.info.mock.calls).toEqual([['[agent-support 3f2a9c1e] i']]);
		expect(logger.warn.mock.calls).toEqual([['[agent-support 3f2a9c1e] w']]);
		expect(logger.error.mock.calls).toEqual([['[agent-support 3f2a9c1e] e']]);
	});

	it('passes on the error given with a line', () => {
		const logger = mockLogger();
		const failure = new Error('decoder failed');

		agentSessionLogger(logger, 'agent-support', SESSION_ID).error('failed to decode', failure);

		expect(logger.error.mock.calls).toEqual([['[agent-support 3f2a9c1e] failed to decode', failure]]);
	});

	it('logs a connection that named no agent under ?', () => {
		const logger = mockLogger();

		agentSessionLogger(logger, undefined, SESSION_ID).info('i');

		expect(logger.info.mock.calls).toEqual([['[? 3f2a9c1e] i']]);
	});
});

describe('logSafeId', () => {
	it('keeps an id of letters, digits, _ and -', () => {
		expect(logSafeId('agent-Support_2')).toBe('agent-Support_2');
	});

	it('replaces what could split or forge a line, and cuts a long id', () => {
		expect(logSafeId('agent-1\n[agent-2 00000000] forged')).toBe('agent-1__agent-2_00000000__forged');
		expect(logSafeId('a'.repeat(200))).toHaveLength(64);
	});
});
