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

// Node/container implementation of the TranslationRuntime: wires the translation core to the
// existing config, Winston logger, OTLP metrics, the Node WebSocket, and the Opus codec facades
// (which themselves pick native vs WASM via OPUS_BACKEND). The Cloudflare Worker will provide its
// own runtime instead of this one.

import { config } from '../config';
import logger from '../logger';
import { writeMetric } from '../metrics';
import { MetricCache } from '../MetricCache';
import { getInstruments } from '../telemetry/instruments';
import { buildServerInfo } from '../serverInfo';
import { OpusDecoder } from '../OpusDecoder/OpusDecoder';
import { OpusEncoder } from '../OpusEncoder/OpusEncoder';
import { provideBase64 } from './base64';
import { parseIntOr, parseTranslationPaceLeadMs } from './env';
import { parseVoiceList } from './voices';
import type { IWebSocket, OutboundWebSocketOptions, TranslationRuntime } from './runtime';
import { defaultTranslationProvider, resolveConfiguredTranslationProvider } from './provider';

// Buffer-based base64 for the per-frame hot path: 20-100x faster than the portable atob/btoa
// fallback, and available on every Node the container runs (node:22 lacks Uint8Array.toBase64).
// Deliberately an import-time side effect: it globally overrides the implementation in base64.ts
// for this process, so it is in place before any frame is encoded. Importing this module from a
// context that shouldn't switch base64 to Buffer (e.g. a Worker bundle) would be a bug anyway —
// this file is Node-only by design.
provideBase64(
	(bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
	(b64) => {
		const buf = Buffer.from(b64, 'base64');
		return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
	},
);

// Warn at most once per process about these settings (the runtime is built per connection).
let warnedTalkTimeoutDisabled = false;
let warnedVoiceList = false;
let loggedVoiceList = false;
let warnedPaceLead = false;

export function createNodeTranslationRuntime(): TranslationRuntime {
	const paceLeadMs = parseTranslationPaceLeadMs(process.env.TRANSLATION_PACE_LEAD_MS, (message) => {
		if (warnedPaceLead) return;
		warnedPaceLead = true;
		logger.warn(message);
	});
	const talkSilenceTimeoutMs = parseIntOr(process.env.TRANSLATION_TALK_SILENCE_TIMEOUT_MS, 350);
	if (talkSilenceTimeoutMs <= 0 && !warnedTalkTimeoutDisabled) {
		warnedTalkTimeoutDisabled = true;
		logger.warn(
			'TRANSLATION_TALK_SILENCE_TIMEOUT_MS <= 0 disables talk-end detection; on the /v1/realtime/translations ' +
				'endpoint (no boundary event) translated sources will never report sending=false until the connection closes.',
		);
	}
	const provider = resolveConfiguredTranslationProvider(config.translation.provider, (m) => logger.error(m));
	const xaiVoices = parseVoiceList(process.env.XAI_TRANSLATION_VOICES, (m) => {
		if (!warnedVoiceList) {
			warnedVoiceList = true;
			logger.warn(m);
		}
	});
	if (xaiVoices !== undefined && !loggedVoiceList) {
		loggedVoiceList = true;
		logger.info(`XAI_TRANSLATION_VOICES: ${xaiVoices.length} voice(s): ${xaiVoices.join(', ')}`);
	}
	return {
		logger,
		config: {
			provider,
			openaiApiKey: config.translation.apiKey,
			translationModel: config.translation.model,
			xaiApiKey: config.translation.xaiApiKey,
			xaiTranslationUrl: config.translation.xaiUrl,
			xaiVoice: config.translation.xaiVoice,
			xaiVoices,
			geminiApiKey: config.translation.geminiApiKey,
			geminiTranslationModel: config.translation.geminiModel,
			geminiVoice: config.translation.geminiVoice,
			geminiEchoTargetLanguage: config.translation.geminiEchoTargetLanguage,
			idleCloseMs: config.translation.idleCloseMs,
			emitTranscripts: config.translation.transcripts,
			debug: config.debug,
			translationUsageUrl: config.translation.usageUrl,
			usageReportIntervalMs: parseIntOr(process.env.TRANSLATION_USAGE_REPORT_INTERVAL_MS, 15000),
			talkSilenceTimeoutMs,
			paceLeadMs,
		},
		writeMetric(metric) {
			writeMetric(undefined, metric as any);
		},
		createMetricBatcher() {
			// MetricCache is the debug-log shim (it counts calls, not `count`); the OTel counters are the record.
			const cache = new MetricCache(undefined);
			return {
				increment: (metric) => {
					cache.increment(metric as any);
					if (metric.name === 'translation_paced_frames_dropped') {
						const count = typeof metric.count === 'number' ? metric.count : 1;
						const reason = typeof metric.errorType === 'string' ? metric.errorType : 'overflow';
						getInstruments().translationPacedFramesDroppedTotal.add(count, { reason });
					}
				},
				flush: () => cache.flush(),
			};
		},
		createOutboundWebSocket(url: string, options?: OutboundWebSocketOptions): IWebSocket {
			// A bearer token goes in the provider's auth subprotocol. A key that is not a bearer token (Gemini)
			// goes in its header: Node's WebSocket (undici) takes `headers` in its init object, which the DOM
			// type does not declare.
			const protocols = [...(options?.protocols ?? [])];
			let ws: WebSocket;
			if (options?.apiKey) {
				const init = { protocols, headers: { [options.apiKey.header]: options.apiKey.value } };
				ws = new WebSocket(url, init as unknown as string[]);
			} else {
				if (options?.bearerToken) {
					protocols.push(`${options.authSubprotocolPrefix ?? 'openai-insecure-api-key.'}${options.bearerToken}`);
				}
				ws = new WebSocket(url, protocols);
			}
			// Gemini sends its JSON in binary frames; an ArrayBuffer decodes synchronously, a Blob (the default)
			// would not, and the order of the messages matters. Text frames (OpenAI, xAI) are not affected.
			ws.binaryType = 'arraybuffer';
			return ws as unknown as IWebSocket;
		},
		createOpusDecoder(options) {
			return new OpusDecoder<24000>(options);
		},
		createOpusEncoder(config_) {
			return new OpusEncoder(config_);
		},
		buildServerInfo(provider) {
			return buildServerInfo({ provider: provider ?? defaultTranslationProvider(this.config) });
		},
	};
}
