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

// Handles a /translate WebSocket entirely in the Worker (no container, no Durable Object): accepts
// the bridge WebSocket via WebSocketPair, drives the shared TranslatorProxy core with the Worker
// runtime (WASM codec, fetch-upgrade outbound to OpenAI), and serializes translated media +
// transcripts back to the bridge. The accepted socket keeps the Worker alive for the session; the
// bridge's periodic pings keep it active (no hibernation).
//
// Transcribe stays on the container (Worker outbound-connection limits); only translate — whose
// fan-out is bounded by (source × language) — runs here.

import type { Env } from './env';
import { TranslatorProxy } from '../src/translatorproxy';
import { normalizeTargetLanguage } from '../src/TranslatorConnection';
import { resolveTranslationProvider } from '../src/translate/provider';
import { GEMINI_TARGET_LANGUAGES } from '../src/translate/geminiProvider';
import type { IWebSocket } from '../src/translate/runtime';
import {
	buildTranslationMediaMessage,
	buildTranslationTalkStartMessage,
	buildTranslationTalkStopMessage,
	buildTranslationTranscriptMessage,
	type TranslationTalkStartData,
	type TranslationTalkStopData,
} from '../src/translate/messages';
import { createDispatcherForwarder } from './dispatcherForwarder';
import type { AppliedConfigOverrides } from './configOverride';
import type { TranslateProvider } from './providerOverride';
import { createWorkerTranslationRuntime } from './translationRuntime';
import { flushTranslationUsage } from '../src/usage-reporter';

/**
 * `providerOverride` is the speech-to-speech provider an operator override (worker/providerOverride.ts)
 * wrote into this request's `provider` parameter, if one did; it is reported in the `info` message,
 * since the parameter alone cannot be told apart from a client-supplied one. `env` already carries
 * the KV config overrides (worker/configOverride.ts); `configOverrides` lists them for the same
 * message.
 */
export function handleTranslate(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	providerOverride?: TranslateProvider,
	configOverrides?: AppliedConfigOverrides,
): Response {
	if (request.headers.get('Upgrade') !== 'websocket') {
		return new Response('Expected WebSocket upgrade', { status: 426 });
	}

	const runtime = createWorkerTranslationRuntime(env, request, providerOverride, configOverrides);
	const url = new URL(request.url);

	// The speech-to-speech provider: `?provider=` or the deployment default. Without its key every
	// direction would fail immediately, so refuse the upgrade with a clear signal for operators.
	const resolved = resolveTranslationProvider(url.searchParams.get('provider') ?? undefined, runtime.config);
	if (resolved.error !== undefined) {
		console.error(`Rejecting /translate: ${resolved.error}`);
		// A client naming an unknown provider is its own mistake (400); a deployment with no key for the
		// provider is ours (503), and the bridge may retry that one.
		return new Response(resolved.error, { status: resolved.kind === 'invalid' ? 400 : 503 });
	}
	const provider = resolved.provider;

	const sendBack = url.searchParams.get('sendBack') === 'true';
	const sendBackInterim = url.searchParams.get('sendBackInterim') === 'true';
	// Dispatcher output, matching the container path: query param first, env var fallback.
	const useDispatcherParam = url.searchParams.get('useDispatcher');
	const useDispatcher = useDispatcherParam !== null ? useDispatcherParam === 'true' : env.USE_DISPATCHER === 'true';
	const sessionId = url.searchParams.get('sessionId') || crypto.randomUUID();

	// Dev/replay path: seed target languages from ?lang= (the JVB drives `sources` instead).
	let initialLanguages: string[] = [];
	const langParam = url.searchParams.get('lang');
	if (langParam) {
		try {
			initialLanguages = langParam
				.split(',')
				.map((l) => l.trim())
				.filter((l) => l.length > 0)
				.map((l) => normalizeTargetLanguage(l, provider));
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			// The error names no codes for Gemini (79 of them, too long for a log line); the 400 lists them.
			const listed = provider === 'gemini' ? `. Supported: ${GEMINI_TARGET_LANGUAGES.join(', ')}` : '';
			return new Response(`${msg}${listed}`, { status: 400 });
		}
	}

	// Translation usage token, forwarded by the JVB as an HTTP header on the connect. Used only to
	// attribute reported translation usage; absent on the dev/replay path.
	const translationToken = request.headers.get('X-Translation-Token') ?? undefined;

	const pair = new WebSocketPair();
	const client = pair[0];
	const server = pair[1];
	server.accept();

	const proxy = new TranslatorProxy(server as unknown as IWebSocket, { initialLanguages, provider, translationToken }, runtime);
	const dispatcher = useDispatcher && env.DISPATCHER_DO ? createDispatcherForwarder(env, sessionId) : null;

	proxy.on('audioFrame', (data: {
		tag: string;
		chunk: number;
		timestamp: number;
		payload: string;
		audioLevel?: number;
		vad?: boolean;
		sequenceNumber: number;
	}) => {
		// Translated audio is the whole point of /translate, so it is always returned to the bridge —
		// unlike transcripts, it is NOT gated on `sendBack` (which only controls transcript emission).
		try {
			server.send(JSON.stringify(buildTranslationMediaMessage(data)));
		} catch {
			// client disconnected mid-flight; 'closed' will fire and tear down the proxy
		}
	});

	// Talk boundaries bracketing the translated audio, mirroring the audioFrame handler above.
	proxy.on('talkStart', (data: TranslationTalkStartData) => {
		try {
			server.send(JSON.stringify(buildTranslationTalkStartMessage(data)));
		} catch {
			// client disconnected mid-flight; 'closed' will fire and tear down the proxy
		}
	});
	proxy.on('talkStop', (data: TranslationTalkStopData) => {
		try {
			server.send(JSON.stringify(buildTranslationTalkStopMessage(data)));
		} catch {
			// client disconnected mid-flight; 'closed' will fire and tear down the proxy
		}
	});

	// Monotonic per-connection counter for transcript message ids (see buildTranslationTranscriptMessage).
	let transcriptSeq = 0;
	proxy.on('transcription', (data: { transcript: string; targetLanguage: string; tag: string; isInterim: boolean }) => {
		const msg = buildTranslationTranscriptMessage(data, transcriptSeq++);
		if (sendBack && (!data.isInterim || sendBackInterim)) {
			try {
				server.send(JSON.stringify(msg));
			} catch {
				// client disconnected mid-flight; 'closed' will fire and tear down the proxy
			}
		}
		// Forward finals to the dispatcher (mirrors the container path in sessionProxy.ts, where non-interim
		// realtime-translation-result messages are dispatched to the per-session DO).
		if (dispatcher && !data.isInterim) {
			dispatcher.forward({
				sessionId,
				endpointId: data.tag,
				text: data.transcript,
				timestamp: msg.timestamp,
				language: data.targetLanguage,
			});
		}
	});

	proxy.on('error', (tag: string, error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`Error in translation connection ${tag}: ${message}`);
	});

	proxy.on('closed', () => {
		// Drain any buffered usage — the final per-direction delta plus sub-threshold batched events —
		// now that the bridge has closed. This fires long after handleTranslate returned its 101 upgrade
		// response, by which point the request's ExecutionContext is finalized: `ctx` is no longer usable
		// and `ctx.waitUntil` throws (TypeError: reading 'waitUntil' of undefined). So start the flush
		// unconditionally, and only register it with waitUntil when that's still callable.
		const flushed = flushTranslationUsage();
		if (typeof ctx?.waitUntil === 'function') {
			try {
				ctx.waitUntil(flushed);
			} catch {
				// ctx already finalized after the upgrade response returned — the flush above still runs.
			}
		}
		void flushed.catch(() => {});
		dispatcher?.close();
		try {
			server.close();
		} catch {
			// already closed
		}
	});

	return new Response(null, { status: 101, webSocket: client });
}
