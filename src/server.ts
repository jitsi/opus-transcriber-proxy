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

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { AgentFailureCode, AgentLifecycleState, DialConfigResult, ProvisioningClient } from './agent/ProvisioningClient';
import http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { config, configWarnings, getAvailableProviders, getDefaultProvider, isValidProvider, isProviderAvailable, type Provider } from './config';
import { parseConfigOverrides } from './serverInfo';
import { extractSessionParameters, type ISessionParameters, redactCredentials } from './utils';
import { TranscriberProxy, type TranscriptionMessage } from './transcriberproxy';
import { TranslatorProxy } from './translatorproxy';
import { AgentProxy, CLOSE_CODE_ENDPOINT_UNREACHABLE, ENDPOINT_UNREACHABLE, type AgentCloseCause } from './agentproxy';
import { closeReason } from './agent/closeReason';
import { DialResolution, ResolvedDial, resolveDial } from './agent/dial';
import type { MixStats } from './agent/mix/SourceTrack';
import { mixEventCounts } from './agent/mix/metrics';
import { resolveMixConfig } from './agent/mixConfig';
import { assertPublicEndpointHost, endpointPortError, hostAllowed, hostDenied } from './agent/endpointGuard';
import { openEndpointSocket } from './agent/endpointSocket';
import { DEFAULT_AGENT_ENCODING } from './agent/mediaFormat';
import { agentSessionLogger, logSafeId } from './agent/sessionLogger';
import { RequestFilteringHttpAgent, RequestFilteringHttpsAgent } from 'request-filtering-agent';
import { normalizeTargetLanguage } from './TranslatorConnection';
import { resolveTranslationProvider } from './translate/provider';
import { createNodeTranslationRuntime } from './translate/nodeRuntime';
import { buildTranslationMediaMessage, buildTranslationTalkStartMessage, buildTranslationTalkStopMessage, buildTranslationTranscriptMessage, type TranslationTalkStartData, type TranslationTalkStopData } from './translate/messages';
import type { IWebSocket } from './translate/runtime';
import type { TextTranslationMessage } from './textTranslate/messages';
import {
	getAvailableTextTranslationProviders,
	getDefaultTextTranslationProvider,
	isTextTranslationProviderAvailable,
	isValidTextTranslationProvider,
	type TextTranslationProvider,
} from './textTranslate/factory';
import { setMetricDebug, writeMetric } from './metrics';
import logger, { addOtlpTransport } from './logger';
import { sessionManager } from './SessionManager';
import { flushTranslationUsage } from './usage-reporter';
import { initTelemetry, initTelemetryLogs, shutdownTelemetry, shutdownTelemetryLogs, isTelemetryEnabled } from './telemetry';
import { getInstruments } from './telemetry/instruments';

// Initialize OpenTelemetry (must be before other initialization)
initTelemetry();
initTelemetryLogs();
addOtlpTransport(isTelemetryEnabled());

// Initialize metric debug logging
setMetricDebug(config.debug);

// Create HTTP server
const server = http.createServer((req, res) => {
	// Log all incoming requests for debugging
	logger.debug(`HTTP ${req.method} ${req.url}`);
	// One string: the log format prints only the message, so a second argument would be dropped.
	logger.debug(`Headers: ${JSON.stringify(redactCredentials(req.headers))}`);

	if (req.url === '/health') {
		res.writeHead(200);
		res.end('OK');
		return;
	}
	// Live session counts, used by the container's Durable Object (onActivityExpired)
	// to decide whether to keep the container alive or let it sleep. WebSocket frames
	// bypass the Container class so its activity timer doesn't see them; this lets the
	// DO renew the timer only while a call is actually in progress.
	// `agents` counts /agent sessions, which the session manager does not track.
	if (req.url === '/status') {
		res.writeHead(200, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({ ...sessionManager.getStats(), agents: activeAgentSessions.size }));
		return;
	}
	res.writeHead(426, { 'Content-Type': 'text/plain' });
	res.end('Upgrade Required: Expected WebSocket connection');
});

// Create WebSocket server
const wss = new WebSocketServer({ noServer: true });

// Active /translate proxies. Unlike transcription sessions (tracked by sessionManager), translation
// proxies are created inline, so track them here for graceful shutdown: SIGTERM closes them so each
// direction flushes its final usage delta into the reporter buffer before we drain it.
const activeTranslateSessions = new Set<TranslatorProxy>();

// Active /agent proxies: closed on SIGTERM like the translation proxies, and counted by /status.
const activeAgentSessions = new Set<AgentProxy>();

/** Largest message accepted from a customer agent (ws defaults to 100 MiB); ~20 s of base64 PCM16 at 24 kHz. */
const AGENT_ENDPOINT_MAX_MESSAGE_BYTES = 1 << 20;

/** The customer endpoint an /agent connection should dial, resolved from the connect's header/params. */
/** What the bridge named on the dial URL: the agent and its conference (an internal JID) and the meeting. */
interface AgentIds {
	conference?: string;
	agentId?: string;
	meetingId?: string;
}

/** The customer endpoint an /agent connection dials, plus the ids the connection reports under. */
type AgentEndpoint = ResolvedDial & AgentIds & { headers: Record<string, string> };

/** Built on first use, so importing this module needs no agent config (tests mock a partial config). */
let provisioningClient: ProvisioningClient | undefined;
function provisioning(): ProvisioningClient {
	provisioningClient ??= new ProvisioningClient({
		url: config.agent.provisioningUrl,
		token: config.agent.provisioningToken,
		host: config.agent.provisioningHost,
		routing: config.agent.provisioningRouting,
		logger,
		onReportGivenUp: (state) => getInstruments().agentStatusReportsGivenUpTotal.add(1, { state }),
	});

	return provisioningClient;
}

/** Constant-time secret comparison; hashing first hides the length difference too. */
function secretsEqual(a: string, b: string): boolean {
	return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

/**
 * Resolves the customer endpoint for an /agent connection. The bridge's dial URL only identifies the agent
 * (`conference`, `agentId`); the dial config is fetched from the provisioning API, so the customer's endpoint
 * and secret never travel through room metadata, jicofo or the bridge. The resolution says whether a failure is
 * worth the bridge retrying (see DialResolution).
 */
async function resolveAgentEndpoint(url: URL): Promise<{ ids: AgentIds; resolution: DialResolution }> {
	const ids: AgentIds = {
		...(url.searchParams.has('conference') ? { conference: url.searchParams.get('conference')! } : {}),
		...(url.searchParams.has('agentId') ? { agentId: url.searchParams.get('agentId')! } : {}),
		...(url.searchParams.has('meeting') ? { meetingId: url.searchParams.get('meeting')! } : {}),
	};

	// The ?endpoint= query param is a dev convenience only: it would let anyone reaching the proxy pick the
	// dial-out target, so it is honored solely when explicitly enabled (AGENT_ALLOW_ENDPOINT_PARAM=true).
	const devEndpoint = config.agent.allowEndpointParam ? url.searchParams.get('endpoint') : null;
	let result: DialConfigResult;
	if (devEndpoint) {
		result = { status: 'ok', config: { endpoint: { url: devEndpoint } } };
	} else if (ids.conference !== undefined && ids.agentId !== undefined && provisioning().enabled) {
		result = await provisioning().fetchDialConfig(ids.conference, ids.agentId);
	} else {
		// Nothing to dial, and nothing a retry would change.
		const reason = provisioning().enabled
			? 'missing conference and agentId query parameters'
			: 'no provisioning API configured (AGENT_PROVISIONING_URL)';
		return { ids, resolution: { kind: 'permanent', reason, report: false } };
	}
	return { ids, resolution: resolveDial(result, config.agent.requireWss) };
}

/**
 * An outbound agent that checks the address actually connected to against the private ranges: the pre-dial lookup
 * in endpointGuard can be answered differently at connect time (DNS rebinding). Private addresses are allowed only
 * with the same dev opt-in as the pre-dial check.
 */
function filteringAgent(url: string) {
	const options = {
		allowPrivateIPAddress: config.agent.allowPrivateEndpoints,
		allowMetaIPAddress: config.agent.allowPrivateEndpoints,
	};
	return url.startsWith('wss:') ? new RequestFilteringHttpsAgent(options) : new RequestFilteringHttpAgent(options);
}

/**
 * A dial that can never succeed: accept the upgrade so the bridge sees the terminal close (4002) rather than an HTTP
 * error it would retry for minutes, and report the agent `failed` once when it is the agent's own config the relay
 * cannot act on (not when the agent no longer exists).
 */
function failAgentPermanently(
		request: http.IncomingMessage,
		socket: import('stream').Duplex,
		head: Buffer,
		ids: AgentIds,
		reason: string,
		report: boolean,
		metricReason: 'config' | 'ssrf',
		code: AgentFailureCode = 'invalid_config'): void {
	logger.warn(`Failing /agent connection for agent ${logSafeId(ids.agentId)} permanently: ${reason}`);
	// A failure that is not reported (the agent is gone, or nothing names it) has no code to count under.
	getInstruments().agentDialFailuresTotal.add(1, { reason: metricReason, code: report ? code : 'none' });
	if (report && ids.conference !== undefined && ids.agentId !== undefined) {
		void provisioning().report(ids.conference, ids.agentId, 'failed', reason, code);
	}
	wss.handleUpgrade(request, socket, head, ws => {
		ws.close(CLOSE_CODE_ENDPOINT_UNREACHABLE, closeReason(reason));
	});
}

/** Why an /agent upgrade was refused with an HTTP error: the `reason` label of otp_agent_upgrade_rejections_total. */
type AgentUpgradeRejection = 'disabled' | 'unauthorized' | 'no_secret' | 'dial_config_unavailable';

/**
 * Handles an /agent WebSocket upgrade: enforces the enable flag, the optional shared secret gating the
 * upgrade, endpoint resolution, and the SSRF guard (which resolves DNS), before accepting the socket.
 * Always closes the socket on rejection.
 */
async function handleAgentUpgrade(
		request: http.IncomingMessage,
		socket: import('stream').Duplex,
		head: Buffer,
		parameters: ISessionParameters): Promise<void> {
	const reject = (status: string, body: string, logMessage: string, metricReason: AgentUpgradeRejection) => {
		logger.error(`Rejecting /agent connection: ${logMessage}`);
		getInstruments().agentUpgradeRejectionsTotal.add(1, { reason: metricReason });
		socket.write(`HTTP/1.1 ${status}\r\n\r\n${body}`);
		socket.destroy();
	};

	if (!config.enableAgent) {
		reject('404 Not Found', 'Agent endpoint disabled', 'agent endpoint disabled', 'disabled');

		return;
	}

	// Shared-secret gate on the upgrade itself, so a network peer that can reach the proxy cannot trigger a
	// dial-out. Enforced only when configured; a warning is logged otherwise (deployments must keep the proxy
	// bridge-only in that case).
	if (config.agent.sharedSecret) {
		const rawToken = request.headers['x-agent-token'];
		const token = Array.isArray(rawToken) ? rawToken[0] : rawToken;

		if (token === undefined || !secretsEqual(token, config.agent.sharedSecret)) {
			reject('401 Unauthorized', 'Invalid or missing agent token', 'invalid or missing X-Agent-Token', 'unauthorized');

			return;
		}
	} else if (!config.agent.allowUnauthenticated) {
		// Said once at startup too: an open /agent dials any agent with the customer's credentials.
		reject('503 Service Unavailable', 'Agent endpoint requires AGENT_SHARED_SECRET', 'AGENT_SHARED_SECRET is not set', 'no_secret');

		return;
	}

	const { ids, resolution } = await resolveAgentEndpoint(parameters.url);

	if (resolution.kind === 'transient') {
		// The bridge retries a refused upgrade, which is what a provisioning hiccup deserves.
		reject('400 Bad Request', resolution.reason, resolution.reason, 'dial_config_unavailable');

		return;
	}
	if (resolution.kind === 'permanent') {
		failAgentPermanently(request, socket, head, ids, resolution.reason, resolution.report, 'config');

		return;
	}
	const dial = resolution.dial;
	const dialUrl = new URL(dial.url);
	const host = dialUrl.hostname;

	// SSRF guard: reject endpoints that resolve to private/internal addresses (and enforce the optional port list and
	// host lists) before dialing out. The outbound agent checks the connected address again (filteringAgent).
	const portError = endpointPortError(dialUrl, config.agent.allowedPorts);

	// A denied host fails as an unreachable one does, code included, and only where the port list and the allowlist would let it through.
	if (portError === null && hostAllowed(host, config.agent.allowedHosts) && hostDenied(host, config.agent.deniedHosts)) {
		logger.warn(`Agent ${logSafeId(ids.agentId)}: endpoint host is in AGENT_DENIED_HOSTS (host=${host})`);
		failAgentPermanently(request, socket, head, ids, ENDPOINT_UNREACHABLE, true, 'ssrf', 'endpoint_unavailable');

		return;
	}

	const ssrfError = portError ?? await assertPublicEndpointHost(host, config.agent.allowedHosts, config.agent.allowPrivateEndpoints);

	if (ssrfError) {
		failAgentPermanently(request, socket, head, ids, `${ssrfError.reason} (host=${host})`, true, 'ssrf', ssrfError.code);

		return;
	}

	const endpoint: AgentEndpoint = {
		...dial,
		...ids,
		headers: dial.authorization !== undefined ? { Authorization: dial.authorization } : {},
	};
	wss.handleUpgrade(request, socket, head, ws => {
		handleAgentConnection(ws, endpoint);
	});
}

/** The variables a KV override set for this container (the keys of CONFIG_OVERRIDES), read once. */
let kvOverriddenVariables: ReadonlySet<string> | undefined;
function kvOverridden(): ReadonlySet<string> {
	kvOverriddenVariables ??= new Set(Object.keys(parseConfigOverrides(process.env.CONFIG_OVERRIDES).overrides));
	return kvOverriddenVariables;
}

function handleAgentConnection(ws: WebSocket, endpoint: AgentEndpoint) {
	// The id the customer gets in `info`, made here so that the session's own lines are logged under it too.
	const sessionId = randomUUID();
	const log = agentSessionLogger(logger, endpoint.agentId, sessionId);
	const host = new URL(endpoint.url).hostname;
	const instruments = getInstruments();
	const startedAt = Date.now();

	// The one line with the whole session id and the meeting, which the bridge and the meeting server log under.
	const meeting = logSafeId(endpoint.meetingId);
	log.info(`New /agent connection: session=${sessionId} meeting=${meeting} fanIn=${endpoint.fanIn} endpoint host=${host}`);
	if (endpoint.unknownMixOptions !== undefined) {
		// The names come from the agent's own config: quoted, and cut, so they cannot split or flood the line.
		log.warn(`ignoring unknown mix options ${JSON.stringify(endpoint.unknownMixOptions.slice(0, 16)).slice(0, 400)}`);
	}

	const agentSession = new AgentProxy(
		ws as unknown as IWebSocket,
		{
			endpointUrl: endpoint.url,
			// The `ws` client here (not the runtime's OpenAI-shaped factory) so the forwarded
			// Authorization header reaches the customer endpoint on the handshake.
			// Past the dial timeout the socket errors, so AgentProxy fails the dial as for any unreachable endpoint.
			createEndpointWebSocket: (url) =>
				openEndpointSocket(url, {
					headers: endpoint.headers,
					maxPayload: AGENT_ENDPOINT_MAX_MESSAGE_BYTES,
					agent: filteringAgent(url),
				}, config.agent.dialTimeoutMs, () => {
					log.warn(`endpoint did not open within ${config.agent.dialTimeoutMs} ms`);
				}) as unknown as IWebSocket,
			customParameters: endpoint.customParameters,
			agentId: endpoint.agentId,
			sessionId,
			// The customer-facing room name only; the JID stays internal (status reports use it).
			conference: endpoint.publicConference,
			meetingId: endpoint.meetingId,
			paceLeadMs: config.agent.paceLeadMs,
			encoding: endpoint.encoding,
			fanIn: endpoint.fanIn,
			// Each option on its own: the agent's inline value, else this deployment's variable (KV included), else the default.
			...(endpoint.fanIn === 'mix' ? { mix: resolveMixConfig(config.agent.mix, endpoint.mix, kvOverridden()) } : {}),
		},
		{ ...createNodeTranslationRuntime(), logger: log },
	);
	activeAgentSessions.add(agentSession);
	// Counted once the session exists, so that each start has the `closed` below to match it.
	instruments.agentSessionStartsTotal.add(1, { fan_in: endpoint.fanIn, encoding: endpoint.encoding ?? DEFAULT_AGENT_ENCODING });
	instruments.agentSessionsActive.add(1);

	agentSession.on('closed', (cause: AgentCloseCause) => {
		activeAgentSessions.delete(agentSession);
		const durationSec = (Date.now() - startedAt) / 1000;
		instruments.agentSessionsActive.add(-1);
		instruments.agentSessionEndsTotal.add(1, { cause });
		instruments.agentSessionDurationSeconds.record(durationSec);
		log.info(`session closed: cause=${cause} duration=${durationSec.toFixed(1)}s`);
		if (ws.readyState === ws.OPEN) {
			ws.close();
		}
	});

	// The counts since the session's last report: every 30 s, and once more when it ends.
	agentSession.on('mixStats', (delta: MixStats) => {
		const events = getInstruments().agentMixEventsTotal;
		for (const [event, count] of Object.entries(mixEventCounts(delta))) {
			if (count > 0) {
				events.add(count, { event });
			}
		}
	});

	agentSession.on('error', (message: string) => {
		log.error(`Agent session error (endpoint host=${host}): ${message}`);
	});

	// The gateway is the only component that sees the customer leg, so it reports its lifecycle itself. Reports are
	// chained, so a retried `active` cannot land after a quick `ended`.
	let reports: Promise<void> = Promise.resolve();
	agentSession.on('lifecycle', ({ state, reason, code }: { state: AgentLifecycleState; reason?: string; code?: AgentFailureCode }) => {
		const { conference, agentId } = endpoint;
		if (state === 'active') {
			instruments.agentDialDurationSeconds.record((Date.now() - startedAt) / 1000);
		}
		// The reason is logged where it was decided; this line is the state the agent is reported in.
		log.info(`lifecycle ${state}${code !== undefined ? ` code=${code}` : ''}`);
		if (conference !== undefined && agentId !== undefined) {
			reports = reports.then(() => state === 'failed'
				? provisioning().report(conference, agentId, state, reason, code)
				: provisioning().report(conference, agentId, state, reason));
		} else if (provisioning().enabled) {
			log.warn(`Agent lifecycle ${state} not reported: the dial URL carries no conference/agentId`);
		}
	});

	// The agent's audio and talk boundaries reuse the mediajson builders shared with /translate.
	agentSession.on(
		'audioFrame',
		(data: {
			tag: string;
			chunk: number;
			timestamp: number;
			payload: string;
			audioLevel?: number;
			vad?: boolean;
			sequenceNumber: number;
		}) => {
			try {
				ws.send(JSON.stringify(buildTranslationMediaMessage(data)));
			} catch {
				// client disconnected mid-flight; 'closed' will fire and tear down the proxy
			}
		},
	);
	agentSession.on('talkStart', (data: TranslationTalkStartData) => {
		try {
			ws.send(JSON.stringify(buildTranslationTalkStartMessage(data)));
		} catch {
			// client disconnected mid-flight; 'closed' will fire and tear down the proxy
		}
	});
	agentSession.on('talkStop', (data: TranslationTalkStopData) => {
		try {
			ws.send(JSON.stringify(buildTranslationTalkStopMessage(data)));
		} catch {
			// client disconnected mid-flight; 'closed' will fire and tear down the proxy
		}
	});
}

// Handle WebSocket upgrades
server.on('upgrade', (request, socket, head) => {
	logger.debug('UPGRADE EVENT TRIGGERED!');
	logger.debug(`Upgrade ${request.method} ${request.url}`);
	logger.debug(`Upgrade Headers: ${JSON.stringify(redactCredentials(request.headers))}`);

	const url = `http://${request.headers.host}${request.url}`;
	let parameters: ISessionParameters;
	try {
		parameters = extractSessionParameters(url);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		socket.write(`HTTP/1.1 400 Bad Request\r\n\r\n${msg}`);
		socket.destroy();
		return;
	}

	logger.debug(`Session parameters: ${JSON.stringify(redactCredentials({ ...parameters }))}`);

	// Validate path
	if (
		!parameters.url.pathname.endsWith('/transcribe') &&
		!parameters.url.pathname.endsWith('/translate') &&
		!parameters.url.pathname.endsWith('/agent')
	) {
		socket.write('HTTP/1.1 400 Bad Request\r\n\r\nBad URL');
		socket.destroy();
		return;
	}

	// Handle the /agent endpoint separately (voice-agent media relay).
	if (parameters.url.pathname.endsWith('/agent')) {
		// Async: the SSRF guard resolves DNS. Errors are handled inside; the socket is always closed on failure.
		handleAgentUpgrade(request, socket, head, parameters).catch(error => {
			logger.error('Error handling /agent upgrade:', error);
			socket.destroy();
		});
		return;
	}

	// Translation usage token, forwarded by the JVB as an HTTP header on the connect
	// (originating from prosody room metadata). Used only to attribute reported
	// translation usage; absent on the dev/replay path. Node types headers as
	// string | string[] | undefined; collapse the (unused here) repeated-header case.
	const rawTranslationToken = request.headers['x-translation-token'];
	const translationToken = Array.isArray(rawTranslationToken) ? rawTranslationToken[0] : rawTranslationToken;

	// Handle the /translate endpoint separately (speech-to-speech translation).
	if (parameters.url.pathname.endsWith('/translate')) {
		if (!config.enableTranslate) {
			socket.write('HTTP/1.1 404 Not Found\r\n\r\nTranslation endpoint disabled');
			socket.destroy();
			return;
		}
		wss.handleUpgrade(request, socket, head, (ws) => {
			handleTranslatorConnection(ws, parameters, translationToken);
		});
		return;
	}

	if (!config.enableTranscribe) {
		socket.write('HTTP/1.1 404 Not Found\r\n\r\nTranscription endpoint disabled');
		socket.destroy();
		return;
	}

	// Validate output method
	if (!parameters.sendBack && !parameters.sendBackInterim && !config.useDispatcher && !parameters.useDispatcher) {
		socket.write('HTTP/1.1 400 Bad Request\r\n\r\nNo transcription output method specified');
		socket.destroy();
		return;
	}

	// Extract per-request credentials for openai_custom provider
	const openaiCustomApiKey = request.headers['x-custom-openai-api-key'] as string | undefined;

	// Accept the WebSocket upgrade
	wss.handleUpgrade(request, socket, head, (ws) => {
		handleWebSocketConnection(ws, parameters, openaiCustomApiKey);
	});
});

let wsConnectionId = 0;

/**
 * Set up WebSocket-specific event handlers (called for every connection/reconnection)
 */
function setupWebSocketEventListeners(ws: WebSocket, session: TranscriberProxy, connectionId: number, sessionId: string | undefined) {
	// Handle WebSocket close
	ws.addEventListener('close', (event) => {
		logger.info(
			`[WS-${connectionId}] Client WebSocket closed: code=${event.code} reason=${event.reason || 'none'} wasClean=${event.wasClean}`,
		);
		clearInterval(stateCheckInterval);

		// Metrics: track WebSocket close events by code
		getInstruments().clientWebsocketCloseTotal.add(1, { code: String(event.code) });

		// Detach session instead of closing immediately (if session resumption enabled)
		if (sessionId && config.sessionResumeEnabled) {
			sessionManager.detachSession(sessionId, session, connectionId);
		} else {
			// No sessionId or resumption disabled - close immediately
			sessionManager.unregisterSession(sessionId, session);
			session.close();
		}
	});

	// Handle WebSocket error
	ws.addEventListener('error', (event) => {
		const errorMessage = 'WebSocket error';
		logger.error(`[WS-${connectionId}] Client WebSocket error:`, errorMessage, event);
		sessionManager.unregisterSession(sessionId, session);
		session.close();
		ws.close(1011, errorMessage);
	});

	// Log initial WebSocket state
	logger.debug(`[WS-${connectionId}] Connection established. readyState=${ws.readyState}`);

	// Monitor WebSocket state changes
	let lastReadyState = ws.readyState;
	const stateCheckInterval = setInterval(() => {
		if (ws.readyState !== lastReadyState) {
			logger.debug(`[WS-${connectionId}] readyState changed: ${lastReadyState} -> ${ws.readyState}`);
			lastReadyState = ws.readyState;
		}
	}, 100);
}

/**
 * Set up session event handlers (called only once for new sessions)
 * Uses parameters stored in session.options
 */
function setupSessionEventHandlers(ws: WebSocket, session: TranscriberProxy, connectionId: number, sessionId: string | undefined) {
	// Get the original parameters from the session options
	const options = session.getOptions();
	const sendBack = options.sendBack;
	const sendBackInterim = options.sendBackInterim;

	// Handle session closed event
	session.on('closed', () => {
		logger.info(`[WS-${connectionId}] Session closed event received, closing WebSocket`);
		ws.close();
	});

	// Handle session error event
	session.on('error', (tag, error) => {
		try {
			const message = `Error in session ${tag}: ${error instanceof Error ? error.message : String(error)}`;
			logger.error(`[WS-${connectionId}] ${message}`);
			sessionManager.unregisterSession(sessionId, session);
			session.close();
			ws.close(1011, message);
		} catch (closeError) {
			// Error handlers do not themselves catch errors, so log with logger
			logger.error(
				`[WS-${connectionId}] Failed to close connections after error in session ${tag}: ${closeError instanceof Error ? closeError.message : String(closeError)}`,
			);
		}
	});

	// Handle interim transcriptions
	if (sendBackInterim) {
		session.on('interim_transcription', (data: TranscriptionMessage) => {
			logger.debug(`[WS-${connectionId}] Received interim transcription`);
			if (sendBack) {
				// Get current WebSocket (may have been reattached)
				const currentWs = session.getWebSocket();
				if (!currentWs || currentWs.readyState !== 1) {
					logger.warn(`[WS-${connectionId}] Cannot send interim: not open (readyState=${currentWs?.readyState})`);
					return;
				}
				try {
					const message = JSON.stringify(data);
					logger.debug(`[WS-${connectionId}] Sending interim for ${data.participant?.id}:`, message);
					currentWs.send(message);
					// OTel metrics: track transcription delivery
					getInstruments().transcriptionsDeliveredTotal.add(1, {
						provider: options.provider || 'unknown',
						is_interim: 'true',
					});
					logger.debug(`[WS-${connectionId}] Sent interim successfully`);
				} catch (error) {
					logger.error(`[WS-${connectionId}] Failed to send interim:`, error);
				}
			} else {
				logger.warn(`[WS-${connectionId}] Not sending interim: sendBack=${sendBack}`);
			}
		});
	}

	// Handle final transcriptions
	session.on('transcription', (data: TranscriptionMessage) => {
		logger.debug(`[WS-${connectionId}] Received final transcription`);

		// Track successful transcription
		writeMetric(undefined, {
			name: 'transcription_success',
			worker: 'opus-transcriber-proxy',
			sessionId: sessionId ?? undefined,
		});

		if (sendBack) {
			// Get current WebSocket (may have been reattached)
			const currentWs = session.getWebSocket();
			if (!currentWs || currentWs.readyState !== 1) {
				logger.warn(`[WS-${connectionId}] Cannot send final: not open (readyState=${currentWs?.readyState})`);
				return;
			}
			try {
				const message = JSON.stringify(data);
				logger.debug(`[WS-${connectionId}] Sending final for ${data.participant?.id}:`, message);
				currentWs.send(message);
				// OTel metrics: track transcription delivery
				getInstruments().transcriptionsDeliveredTotal.add(1, {
					provider: options.provider || 'unknown',
					is_interim: 'false',
				});
				logger.debug(`[WS-${connectionId}] Sent final successfully`);
			} catch (error) {
				logger.error(`[WS-${connectionId}] Failed to send final:`, error);
			}
		} else {
			logger.warn(`[WS-${connectionId}] Not sending final: sendBack=${sendBack}`);
		}

		// Note: Cross-tag context sharing is handled automatically within TranscriberProxy
		// When one tag generates a transcript, it's broadcast to other tags in the same session
	});

	// Handle text translations of finals (one event per requested target language). Gated on
	// sendBack like transcriptions; not forwarded to the dispatcher, which stores the original
	// transcript only.
	session.on('translation', (data: TextTranslationMessage) => {
		if (!sendBack) {
			return;
		}
		const currentWs = session.getWebSocket();
		if (!currentWs || currentWs.readyState !== 1) {
			logger.warn(`[WS-${connectionId}] Cannot send translation: not open (readyState=${currentWs?.readyState})`);
			return;
		}
		try {
			currentWs.send(JSON.stringify(data));
			logger.debug(`[WS-${connectionId}] Sent ${data.language} translation for ${data.participant?.id}`);
		} catch (error) {
			logger.error(`[WS-${connectionId}] Failed to send translation:`, error);
		}
	});
}

function handleTranslatorConnection(ws: WebSocket, parameters: ISessionParameters, translationToken?: string) {
	const { url } = parameters;
	const sendBack = parameters.sendBack;

	const runtime = createNodeTranslationRuntime();

	// The speech-to-speech provider: `?provider=` or the deployment default. Without its key every
	// TranslatorConnection would fail immediately, so reject the upgrade with a clear signal for operators.
	const resolved = resolveTranslationProvider(parameters.provider, runtime.config);
	if (resolved.error !== undefined) {
		logger.error(`Rejecting /translate connection: ${resolved.error}`);
		// 1008 (policy) for a client naming an unknown provider, 1011 for a deployment missing a key.
		// closeReason cuts by UTF-8 bytes: the message echoes the caller's value, and ws throws above 123 bytes.
		ws.close(resolved.kind === 'invalid' ? 1008 : 1011, closeReason(resolved.error));
		return;
	}
	const provider = resolved.provider;

	// Seed the initially-active target languages from `?lang=` for the dev/replay path only.
	// The JVB connects without `lang` and drives synthetic sources via `sources` control events.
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
			logger.error(`Rejecting /translate connection: ${msg}`);
			// WebSocket close reasons are capped at 123 bytes; a longer reason makes ws.close throw and leaves
			// the socket open. The full detail is already logged above.
			ws.close(1002, msg.slice(0, 123));
			return;
		}
	}

	const translateSession = new TranslatorProxy(
		ws as unknown as IWebSocket,
		{ initialLanguages, provider, translationToken },
		runtime,
	);
	activeTranslateSessions.add(translateSession);

	translateSession.on('closed', () => {
		activeTranslateSessions.delete(translateSession);
		if (ws.readyState === ws.OPEN) {
			ws.close();
		}
	});

	translateSession.on('error', (tag: string, error: any) => {
		// A single (source, language) connection failing must not tear down the whole /translate session, which
		// carries every speaker/language. The failed connection self-removes from the proxy, and the source's
		// next media frame reopens it after the direction's reopen backoff (TranslatorProxy), so just log here.
		const message = `Error in translation connection ${tag}: ${error instanceof Error ? error.message : String(error)}`;
		logger.error(message);
	});

	// Monotonic per-connection counter for transcript message ids, so two events for the same tag within
	// the same millisecond can't collide (Date.now() alone would).
	let transcriptSeq = 0;
	translateSession.on('transcription', (data: { transcript: string; targetLanguage: string; tag: string; isInterim: boolean }) => {
		if (!sendBack) {
			return;
		}
		// Interim (delta) transcripts only when interim output is requested; finals always (under sendBack).
		if (data.isInterim && !parameters.sendBackInterim) {
			return;
		}
		const msg = buildTranslationTranscriptMessage(data, transcriptSeq++);
		try {
			ws.send(JSON.stringify(msg));
		} catch {
			// ignore
		}
	});

	translateSession.on(
		'audioFrame',
		(data: {
			tag: string;
			language: string;
			chunk: number;
			timestamp: number;
			payload: string;
			audioLevel?: number;
			vad?: boolean;
			sequenceNumber: number;
		}) => {
			// Translated audio is the whole point of /translate, so it is always returned to the bridge —
			// unlike transcripts, it is NOT gated on `sendBack` (which only controls transcript emission).
			const audioMessage = buildTranslationMediaMessage(data);
			try {
				ws.send(JSON.stringify(audioMessage));
			} catch {
				// ignore
			}
		},
	);

	// Talk boundaries bracketing the translated audio, mirroring the audioFrame handler above.
	translateSession.on('talkStart', (data: TranslationTalkStartData) => {
		try {
			ws.send(JSON.stringify(buildTranslationTalkStartMessage(data)));
		} catch {
			// client disconnected mid-flight; 'closed' will fire and tear down the proxy
		}
	});
	translateSession.on('talkStop', (data: TranslationTalkStopData) => {
		try {
			ws.send(JSON.stringify(buildTranslationTalkStopMessage(data)));
		} catch {
			// client disconnected mid-flight; 'closed' will fire and tear down the proxy
		}
	});
}

export function handleWebSocketConnection(ws: WebSocket, parameters: ISessionParameters, openaiCustomApiKey?: string) {
	const { sessionId, language, provider: requestedProvider, encoding, sendBack, sendBackInterim, tags, openaiCustomUrl, deepgramMipOptOut, xaiEndpointing, xaiSmartTurn, xaiSmartTurnTimeout, xaiGranularFinals, xaiGranularStabilityMs, xaiGranularGuardWords, xaiSttEndpoint, textTranslationProvider: requestedTextTranslationProvider } = parameters;
	const connectionId = ++wsConnectionId;

	logger.info(
		`[WS-${connectionId}] New WebSocket connection, sessionId=${sessionId}, provider=${requestedProvider || 'default'}, encoding=${encoding}`,
	);

	let session: TranscriberProxy;
	let isResume = false;

	// A resumed session keeps its original options. A caller that names an xAI STT endpoint asked
	// for it on purpose, so a connection that names one that differs from the session's (the
	// default included, and a name that is not configured) is refused with 1002 and does not resume:
	// the session would otherwise carry on, silently, on an endpoint the caller did not ask for. It
	// runs before the session is touched, so the refusal leaves the session and its current
	// connection as they were. The bridge can start a new session with a new sessionId. A connection
	// that names no endpoint still resumes, and the log says which endpoint the session keeps. Both
	// names passed the shape check, so they are safe to log.
	const refuseEndpointMismatch = (existing: TranscriberProxy | undefined): boolean => {
		if (!existing) return false;
		const kept = existing.getOptions().xaiSttEndpoint;
		if (xaiSttEndpoint && xaiSttEndpoint !== kept) {
			const errorMessage = `This session uses xAI STT endpoint ${kept ?? 'default'}, not '${xaiSttEndpoint}'. Start a new session.`;
			logger.error(`[WS-${connectionId}] Refusing to resume session ${sessionId}: ${errorMessage}`);
			ws.close(1002, closeReason(errorMessage));
			return true;
		}
		if (kept && !xaiSttEndpoint) {
			logger.warn(`[WS-${connectionId}] Session ${sessionId} keeps its xAI STT endpoint ${kept}; this connection named none`);
		}
		return false;
	};

	// Check for existing session (detached OR active)
	if (sessionId && sessionManager.hasSession(sessionId)) {
		// Detached session - resume from grace period
		if (refuseEndpointMismatch(sessionManager.getDetachedSession(sessionId))) return;
		try {
			session = sessionManager.reattachSession(sessionId, ws);
			isResume = true;
			logger.info(`[WS-${connectionId}] Session ${sessionId} resumed from detached state (original params will be used)`);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			logger.error(`[WS-${connectionId}] Failed to resume session ${sessionId}: ${msg}`);
			ws.close(1011, `Failed to resume session: ${msg}`);
			return;
		}
	} else if (sessionId && sessionManager.hasActiveSession(sessionId)) {
		// Active session - force-close existing connection and attach new one
		if (refuseEndpointMismatch(sessionManager.getActiveSession(sessionId))) return;
		session = sessionManager.getActiveSession(sessionId)!;
		session.reattachWebSocket(ws);
		isResume = true;
		logger.warn(`[WS-${connectionId}] Duplicate connection for ${sessionId}, force-closing previous connection (original params will be used)`);
	} else {
		// Create new session
		// Determine which provider to use
		let provider: Provider | undefined;

		if (requestedProvider) {
			// Provider specified in URL
			if (!isValidProvider(requestedProvider)) {
				const errorMessage = `Invalid provider: ${requestedProvider}. Valid providers are: openai, openai_custom, gemini, deepgram, dummy`;
				logger.error(`[WS-${connectionId}] ${errorMessage}`);
				ws.close(1002, errorMessage);
				return;
			}

			if (!isProviderAvailable(requestedProvider)) {
				const errorMessage = `Provider '${requestedProvider}' is not available. Available providers: ${getAvailableProviders().join(', ')}`;
				logger.error(`[WS-${connectionId}] ${errorMessage}`);
				ws.close(1002, errorMessage);
				return;
			}

			provider = requestedProvider;
			logger.info(`[WS-${connectionId}] Using requested provider: ${provider}`);
		} else {
			// No provider specified, use default
			provider = getDefaultProvider() || undefined;
			logger.info(`[WS-${connectionId}] Using default provider: ${provider}`);
		}

		// A caller that names an xAI STT endpoint asked for it on purpose, for example to keep audio
		// in a region. So the connection is never moved silently: it closes if the provider is not
		// xAI (a provider override, a PROVIDERS_PRIORITY change or a missing xAI key can do that),
		// and it closes if the name is not configured. Neither case falls back to another provider
		// or to the default endpoint. The name was checked for shape in extractSessionParameters, so
		// it is safe to log. This runs for a new session. A resume is checked in refuseEndpointMismatch.
		if (xaiSttEndpoint) {
			let errorMessage: string | undefined;
			if (provider !== 'xai') {
				errorMessage = `xai_stt_endpoint needs the xAI provider, but the provider for this connection is ${provider ?? 'none'}`;
			} else if (!config.xai.sttEndpoints.has(xaiSttEndpoint)) {
				const configured = [...config.xai.sttEndpoints.keys()].join(', ') || 'none';
				errorMessage = `Unknown xAI STT endpoint '${xaiSttEndpoint}'. Configured endpoints: ${configured}`;
			}
			if (errorMessage) {
				logger.error(`[WS-${connectionId}] ${errorMessage}`);
				ws.close(1002, closeReason(errorMessage));
				return;
			}
		}

		// Validate openai_custom requirements early, before creating the session
		if (provider === 'openai_custom') {
			if (!openaiCustomApiKey) {
				const errorMessage = 'X-Custom-Openai-Api-Key header is required for openai_custom provider';
				logger.error(`[WS-${connectionId}] ${errorMessage}`);
				ws.close(1002, errorMessage);
				return;
			}
			if (!openaiCustomUrl) {
				const errorMessage = 'openaiCustomUrl query parameter is required for openai_custom provider';
				logger.error(`[WS-${connectionId}] ${errorMessage}`);
				ws.close(1002, errorMessage);
				return;
			}
			let parsedCustomUrl: URL;
			try {
				parsedCustomUrl = new URL(openaiCustomUrl);
			} catch {
				const errorMessage = 'openaiCustomUrl is not a valid URL';
				logger.error(`[WS-${connectionId}] ${errorMessage}`);
				ws.close(1002, errorMessage);
				return;
			}
			if (config.openaiCustomRequireWss && parsedCustomUrl.protocol !== 'wss:') {
				const errorMessage = 'openaiCustomUrl must use wss:// scheme (set OPENAI_CUSTOM_REQUIRE_WSS=false to allow ws://)';
				logger.error(`[WS-${connectionId}] ${errorMessage}`);
				ws.close(1002, errorMessage);
				return;
			}
			logger.info(`[WS-${connectionId}] openai_custom WebSocket URL: ${parsedCustomUrl.hostname}`);
		}

		// Resolve the per-connection text-translation provider override, if any.
		//
		// Unlike the transcription `provider`, an unusable value here does NOT close the socket: text
		// translation is an optional addition to the session, so a stale parameter in a deployment's
		// URL template must not take transcription down with it. The error is logged loudly and the
		// configured default is used instead.
		let textTranslationProvider: TextTranslationProvider | undefined;
		if (requestedTextTranslationProvider) {
			if (!isValidTextTranslationProvider(requestedTextTranslationProvider)) {
				logger.error(
					`[WS-${connectionId}] Invalid text_translation_provider: ${requestedTextTranslationProvider}. Valid providers are: openai, xai, gemini, google, stub. Using the configured default instead`,
				);
			} else if (!isTextTranslationProviderAvailable(requestedTextTranslationProvider)) {
				logger.error(
					`[WS-${connectionId}] Text translation provider '${requestedTextTranslationProvider}' is not available. Available providers: ${getAvailableTextTranslationProviders().join(', ') || '(none)'}. Using the configured default instead`,
				);
			} else {
				textTranslationProvider = requestedTextTranslationProvider;
				logger.info(`[WS-${connectionId}] Using requested text translation provider: ${textTranslationProvider}`);
			}
		}

		// Create transcription session
		// Within this session, multiple participants (tags) can send audio
		// Each tag gets its own backend connection, and transcripts are shared between tags
		session = new TranscriberProxy(ws, { language, sessionId, provider, encoding, sendBack, sendBackInterim, tags, openaiCustomUrl, openaiCustomApiKey, deepgramMipOptOut, xaiEndpointing, xaiSmartTurn, xaiSmartTurnTimeout, xaiGranularFinals, xaiGranularStabilityMs, xaiGranularGuardWords, xaiSttEndpoint, textTranslationProvider });

		// Register the new session
		sessionManager.registerSession(sessionId, session);

		logger.info(`[WS-${connectionId}] Created new session ${sessionId}`);
	}

	// Setup WebSocket event handlers (always for every connection)
	setupWebSocketEventListeners(ws, session, connectionId, sessionId);

	// Setup session event handlers (only for new sessions to avoid accumulation)
	if (!isResume) {
		setupSessionEventHandlers(ws, session, connectionId, sessionId);
	}
}

// Start server
const PORT = config.server.port;
const HOST = config.server.host;

server.listen(PORT, HOST, () => {
	// Said on stderr when the config loaded, before the logger existed.
	for (const warning of configWarnings) {
		logger.warn(warning);
	}
	// Say which named xAI STT endpoints are live, so an operator can confirm what loaded. A
	// connection that names an endpoint that is missing here closes with 1002, so an entry that was
	// dropped is an error. An empty map that was set on purpose is not.
	const endpointNames = [...config.xai.sttEndpoints.keys()].join(', ') || 'none';
	if (config.xai.sttEndpointsDropped > 0) {
		logger.error(
			`XAI_STT_ENDPOINTS: ${config.xai.sttEndpointsDropped} entry or entries were dropped (see the warnings above). Loaded: ${endpointNames}. A connection that names a dropped endpoint closes with 1002`,
		);
	} else if (config.xai.sttEndpoints.size > 0) {
		logger.info(`XAI_STT_ENDPOINTS loaded: ${endpointNames}`);
	}
	if (config.enableAgent && !provisioning().enabled) {
		logger.warn('AGENT_PROVISIONING_URL is not set: dial configs cannot be fetched and the media leg is not reported; only the dev ?endpoint= path can dial.');
	}
	if (config.enableAgent && !config.agent.sharedSecret) {
		if (config.agent.allowUnauthenticated) {
			logger.warn('AGENT_SHARED_SECRET is not set and AGENT_ALLOW_UNAUTHENTICATED=true: the /agent upgrade is unauthenticated. Dev only; keep the proxy reachable from the bridge alone.');
		} else {
			logger.error('AGENT_SHARED_SECRET is not set: /agent refuses every upgrade until it is set (or AGENT_ALLOW_UNAUTHENTICATED=true, dev only).');
		}
	}
	logger.info('='.repeat(60));
	logger.info('opus-transcriber-proxy started');
	logger.info('='.repeat(60));

	// Server info
	logger.info(`Server: ${HOST}:${PORT}`);
	logger.info(`WebSocket endpoint: ws://${HOST}:${PORT}/transcribe`);
	logger.info('');

	// Provider configuration
	const availableProviders = getAvailableProviders();
	const defaultProvider = getDefaultProvider();

	if (availableProviders.length === 0) {
		logger.error('No providers are available! Please configure at least one provider with API keys.');
		logger.error('Set OPENAI_API_KEY, GEMINI_API_KEY, or DEEPGRAM_API_KEY in your environment.');
		process.exit(1);
	}

	logger.info(`Available providers: ${availableProviders.join(', ')}`);
	const kvOverrides = parseConfigOverrides(process.env.CONFIG_OVERRIDES);
	if (kvOverrides.error) {
		logger.warn(`CONFIG_OVERRIDES is set but unusable (${kvOverrides.error}); the info message will not report the KV overrides`);
	} else if (Object.keys(kvOverrides.overrides).length > 0) {
		logger.info(`Config overrides from KV at start: ${JSON.stringify(kvOverrides.overrides)}`);
	}
	if (defaultProvider) {
		logger.info(`Default provider: ${defaultProvider}`);
	} else {
		logger.error('No default provider available! Check PROVIDERS_PRIORITY configuration.');
		process.exit(1);
	}
	logger.info('');

	// Text translation configuration (the /transcribe path; target languages come from the bridge)
	logger.info('Text Translation:');
	logger.info(`  Enabled: ${config.textTranslation.enabled}`);
	if (config.textTranslation.enabled) {
		const availableTextProviders = getAvailableTextTranslationProviders();
		const defaultTextProvider = getDefaultTextTranslationProvider();
		logger.info(`  Priority: ${config.textTranslation.providersPriority.join(', ')}`);
		logger.info(`  Available providers: ${availableTextProviders.join(', ') || '(none)'}`);
		if (defaultTextProvider) {
			logger.info(`  Default provider: ${defaultTextProvider}`);
		} else {
			// Not fatal: transcription still works, and the requested languages are dropped with a
			// log message on the first `sources` event that asks for one.
			logger.error('  No text translation provider is available! Requested languages will be dropped.');
		}
		logger.info(`  History: ${config.textTranslation.historyTurns} turns / ${config.textTranslation.historyMaxChars} chars`);
		logger.info(`  Speaker labels: ${config.textTranslation.includeSpeakers}`);
		logger.info(`  Timeout: ${config.textTranslation.timeoutMs}ms`);
	}
	logger.info('');

	// Transcription settings
	logger.info('Transcription Settings:');
	logger.info(`  Force Commit Timeout: ${config.forceCommitTimeout}s`);
	logger.info(`  Broadcast Transcripts: ${config.broadcastTranscripts}`);
	if (config.broadcastTranscripts) {
		logger.info(`  Broadcast Max Size: ${config.broadcastTranscriptsMaxSize} bytes`);
	}
	logger.info('');

	// Session resumption settings
	logger.info('Session Resumption:');
	logger.info(`  Enabled: ${config.sessionResumeEnabled}`);
	if (config.sessionResumeEnabled) {
		logger.info(`  Grace Period: ${config.sessionResumeGracePeriod}s`);
	}
	logger.info('');

	// Debug/Development settings
	logger.info('Debug Settings:');
	logger.info(`  Log Level: ${config.logLevel}`);
	logger.info(`  Debug Mode: ${config.debug}`);
	logger.info(`  Dump WebSocket Messages: ${config.dumpWebSocketMessages}`);
	logger.info(`  Dump Transcripts: ${config.dumpTranscripts}`);
	if (config.dumpWebSocketMessages || config.dumpTranscripts) {
		logger.info(`  Dump Base Path: ${config.dumpBasePath}`);
	}
	logger.info('');

	// Telemetry settings
	logger.info('Telemetry:');
	logger.info(`  Enabled: ${isTelemetryEnabled()}`);
	if (isTelemetryEnabled()) {
		logger.info(`  OTLP Endpoint: ${config.otlp.endpoint}`);
		logger.info(`  Environment: ${config.otlp.env || '(not set)'}`);
		logger.info(`  Export Interval: ${config.otlp.exportIntervalMs}ms`);
	}

	logger.info('='.repeat(60));
});

// Graceful shutdown
process.on('SIGTERM', async () => {
	logger.info('SIGTERM received, closing server...');

	// Shut down transcription sessions (SessionManager) and close active translation proxies — each
	// TranslatorConnection flushes its final usage delta into the reporter buffer on close — so the
	// buffer is complete before we drain it below.
	sessionManager.shutdown();
	for (const session of activeTranslateSessions) {
		session.close();
	}
	for (const session of activeAgentSessions) {
		session.close();
	}

	// Flush any buffered translation usage, then shutdown telemetry. The logs pipeline shuts down
	// last, so the log lines written during the metrics shutdown (the stale-marker result) still
	// reach the OTLP log endpoint.
	await Promise.all([flushTranslationUsage(), shutdownTelemetry()]);
	await shutdownTelemetryLogs();

	server.close(() => {
		logger.info('Server closed');
		process.exit(0);
	});
});
