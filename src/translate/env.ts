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

// Worker-safe env helpers shared by the Node and Worker translation runtimes. Lives under
// src/translate/ so both import one copy (no node-only deps) — see nodeRuntime.ts / worker/translationRuntime.ts.

/** Parse an integer env var, falling back to a default when unset or non-numeric. */
export function parseIntOr(value: string | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	const parsed = parseInt(value, 10);
	return Number.isNaN(parsed) ? fallback : parsed;
}

/** Parse an optional integer env var: undefined when unset, empty or non-numeric. */
export function parseIntOrUndefined(value: string | undefined): number | undefined {
	if (value === undefined || value === '') return undefined;
	const parsed = parseInt(value, 10);
	return Number.isNaN(parsed) ? undefined : parsed;
}

/**
 * The lead (ms) of a pacer that is pacing: the agent's default, and what a translation direction paces at while
 * its stream runs, or within the last `PACE_HOLD_MS` ran, over `PACE_PASS_THROUGH_MS` ahead of real time. See `TranslationRuntimeConfig.paceLeadMs`.
 */
export const DEFAULT_PACE_LEAD_MS = 200;
/**
 * How far ahead of real time (ms) a translation direction's audio may run and still be forwarded as it arrives,
 * while `TRANSLATION_PACE_LEAD_MS` is unset. Twice the furthest a provider that delivers at about real time was
 * seen ahead (OpenAI: 400 ms chunks, at most about 0.5 s ahead), and well inside a client's jitter buffer (4 s).
 */
export const PACE_PASS_THROUGH_MS = 1000;
/**
 * How long (ms) a translation direction stays paced after its audio last ran over `PACE_PASS_THROUGH_MS` ahead.
 * Long enough that a provider which bursts every phrase stays paced between phrases; short enough that one
 * backlog delivered at once after a stall does not leave a real-time stream paced for the rest of a meeting.
 */
export const PACE_HOLD_MS = 30_000;
/** Below one 20 ms frame no frame could ever fit the lead; `MediaPacer` raises such a lead to one frame. */
const MIN_PACE_LEAD_MS = 20;
/** A lead this large exceeds the jitter buffer the pacer exists to protect (about 4 s); accepted, but warned. */
const LARGE_PACE_LEAD_MS = 2000;

/**
 * The agent's pacer lead (`AGENT_PACE_LEAD_MS`): unset, or a value refused with a warning, is
 * `DEFAULT_PACE_LEAD_MS`. The rules are `parsePaceLead`'s, shared with the translation lead.
 */
export function parsePaceLeadMs(value: string | undefined, warn: (message: string) => void, name = 'AGENT_PACE_LEAD_MS'): number {
	return parsePaceLead(value, warn, name, DEFAULT_PACE_LEAD_MS, String(DEFAULT_PACE_LEAD_MS));
}

/**
 * `TRANSLATION_PACE_LEAD_MS` for the translation runtimes: as `parsePaceLeadMs`, except that unset, and a
 * value refused with a warning, are `undefined`, so the connection chooses the lead from what its provider's
 * audio does (`TranslationRuntimeConfig.paceLeadMs`).
 */
export function parseTranslationPaceLeadMs(value: string | undefined, warn: (message: string) => void): number | undefined {
	return parsePaceLead(
		value,
		warn,
		'TRANSLATION_PACE_LEAD_MS',
		undefined,
		`the default (audio up to ${PACE_PASS_THROUGH_MS} ms ahead of real time is forwarded as it arrives; a stream further ahead is paced at ${DEFAULT_PACE_LEAD_MS})`,
	);
}

/**
 * Parse a pacer lead variable, saying through `warn` what a value that is not what the operator meant is taken
 * as: unset → the fallback; not a whole number → the fallback (a typo must not silently change the lead);
 * negative → the fallback (a typo such as -200 must not silently remove the pacing; 0 is the explicit off switch
 * for translation, and for the agent the pacer raises 0 to one frame); 1-19 → 20, the one-frame floor the pacer
 * applies anyway; over 2 s → accepted with a warning. One set of rules for the translation and the agent lead.
 */
function parsePaceLead<T extends number | undefined>(
	value: string | undefined,
	warn: (message: string) => void,
	name: string,
	fallback: T,
	fallbackText: string,
): number | T {
	if (value === undefined || value === '') return fallback;
	if (!/^\s*-?\d+\s*$/.test(value)) {
		warn(`${name}=${value} is not a whole number of milliseconds; using ${fallbackText}`);
		return fallback;
	}
	const parsed = parseInt(value, 10);
	if (parsed < 0) {
		warn(`${name}=${value} is negative; using ${fallbackText} (set 0 to disable pacing)`);
		return fallback;
	}
	if (parsed > 0 && parsed < MIN_PACE_LEAD_MS) {
		warn(`${name}=${value} is less than one ${MIN_PACE_LEAD_MS} ms frame; using ${MIN_PACE_LEAD_MS}`);
		return MIN_PACE_LEAD_MS;
	}
	if (parsed > LARGE_PACE_LEAD_MS) {
		warn(
			`${name}=${value} lets ${parsed} ms of audio run ahead of real time, ` +
				`which a client's jitter buffer (about 4 s) may not hold`,
		);
	}
	return parsed;
}
