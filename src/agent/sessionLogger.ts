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

import type { Logger } from '../translate/runtime';

/** How much of the session id goes on every line; the opening line has all of it. */
const SESSION_ID_PREFIX_LENGTH = 8;

/** An id from the dial URL for a log line: cleaned and cut, so it cannot split or flood the line. */
export function logSafeId(id: string | undefined): string {
	return id === undefined ? '?' : id.replace(/[^\w-]/g, '_').slice(0, 64);
}

/**
 * A logger that names the agent and its session on every line: one process serves several /agent sessions at once,
 * and their lines interleave.
 */
export function agentSessionLogger(logger: Logger, agentId: string | undefined, sessionId: string): Logger {
	const prefix = `[${logSafeId(agentId)} ${sessionId.slice(0, SESSION_ID_PREFIX_LENGTH)}] `;

	return {
		debug: (message) => logger.debug(prefix + message),
		info: (message) => logger.info(prefix + message),
		warn: (message) => logger.warn(prefix + message),
		error: (message, error) => (error === undefined ? logger.error(prefix + message) : logger.error(prefix + message, error)),
	};
}
