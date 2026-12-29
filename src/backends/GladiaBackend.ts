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

/**
 * Gladia live backend for transcription
 *
 * Gladia takes two steps: a POST with the API key and the session settings returns a WebSocket
 * URL that carries its own token, then the audio goes to that URL as binary 16 kHz PCM frames.
 * Gladia ends an utterance after `endpointing` seconds of silence in the audio and has no message
 * to end one early, so forceCommit() sends that silence. The session stays open.
 */

import { randomUUID } from 'crypto';
import WsWebSocket from 'ws';
import { config } from '../config';
import { writeMetric } from '../metrics';
import logger from '../logger';
import { boundErrorText, describeErrorFrame, describeParseFailure } from '../errorFrame';
import type { TranscriptionBackend, BackendConfig, AudioFormat } from './TranscriptionBackend';
import type { TranscriptionMessage } from '../transcriberproxy';

const GLADIA_SAMPLE_RATE = 16000;

// Limit for the POST that creates the session, and for the WebSocket handshake after it.
const CONNECT_TIMEOUT_MS = 10_000;

// Sent on top of the endpointing silence, so that Gladia's VAD surely crosses its threshold.
const IDLE_SILENCE_MARGIN_S = 0.3;

// Any other close code leaves the session running at Gladia, where it waits about a minute for the
// client to come back and counts against the concurrency limit of the account.
const END_SESSION_CLOSE_CODE = 1000;

interface PendingUtterance {
	id: string;
	messageId: string;
	startedAt: number;
	text: string;
	language?: string;
}

export class GladiaBackend implements TranscriptionBackend {
	private ws?: WsWebSocket;
	private status: 'pending' | 'connected' | 'failed' | 'closed' = 'pending';
	private readonly abort = new AbortController();
	private participantInfo: any;
	private tag: string;
	// The utterance that has interims and no final yet.
	private pending?: PendingUtterance;

	onInterimTranscription?: (message: TranscriptionMessage) => void;
	onCompleteTranscription?: (message: TranscriptionMessage, midUtterance?: boolean) => void;
	onError?: (errorType: string, errorMessage: string, recoverable?: boolean) => void;
	onClosed?: () => void;

	constructor(tag: string, participantInfo: any) {
		this.tag = tag;
		this.participantInfo = participantInfo;
	}

	async connect(backendConfig: BackendConfig): Promise<void> {
		try {
			const url = await this.createSession(backendConfig);
			this.abort.signal.throwIfAborted();
			await this.openWebSocket(url);
		} catch (error) {
			const message = error instanceof Error ? error.message : 'Unknown error';
			// close() during the connect is not a failure of the provider
			if (!this.abort.signal.aborted) {
				logger.error(`Failed to connect to Gladia for tag ${this.tag}: ${message}`);
				this.writeErrorMetric('connection_failed');
				this.onError?.('connection_failed', message);
				this.close();
				this.status = 'failed';
			}
			throw error;
		}
	}

	async sendAudio(audioBase64: string): Promise<void> {
		if (!this.ws || this.status !== 'connected') {
			throw new Error(`Cannot send audio: connection not ready (status: ${this.status})`);
		}

		this.ws.send(Buffer.from(audioBase64, 'base64'));
	}

	forceCommit(): void {
		if (this.status !== 'connected' || !this.ws) {
			return;
		}

		logger.debug(`Sending silence to end the utterance of idle connection ${this.tag}`);
		const samples = Math.ceil((config.gladia.endpointing + IDLE_SILENCE_MARGIN_S) * GLADIA_SAMPLE_RATE);
		this.ws.send(Buffer.alloc(samples * 2));
	}

	updatePrompt(_prompt: string): void {
		// Gladia takes no prompt
	}

	close(): void {
		logger.debug(`Closing Gladia backend for tag: ${this.tag}`);
		this.abort.abort();
		// Forget the socket first: closing one that is still connecting emits 'error' and 'close'
		const ws = this.ws;
		this.ws = undefined;
		this.status = 'closed';
		ws?.close(END_SESSION_CLOSE_CODE);
	}

	getStatus(): 'pending' | 'connected' | 'failed' | 'closed' {
		return this.status;
	}

	getDesiredAudioFormat(_inputFormat: AudioFormat): AudioFormat {
		return { encoding: 'l16', sampleRate: GLADIA_SAMPLE_RATE };
	}

	/** Creates the session and returns its WebSocket URL. The URL carries a token: do not log it. */
	private async createSession(backendConfig: BackendConfig): Promise<string> {
		// Gladia takes a two-letter code, not e.g. en-US
		const languages = backendConfig.language ? [backendConfig.language.split('-')[0].toLowerCase()] : config.gladia.languages;

		const response = await fetch(`${config.gladia.apiUrl}/v2/live`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'x-gladia-key': config.gladia.apiKey },
			body: JSON.stringify({
				model: backendConfig.model || config.gladia.model,
				encoding: 'wav/pcm',
				sample_rate: GLADIA_SAMPLE_RATE,
				bit_depth: 16,
				channels: 1,
				endpointing: config.gladia.endpointing,
				...(languages.length ? { language_config: { languages, code_switching: languages.length > 1 } } : {}),
				messages_config: {
					receive_partial_transcripts: true,
					receive_final_transcripts: true,
					receive_speech_events: false,
					receive_pre_processing_events: false,
					receive_realtime_processing_events: false,
					receive_post_processing_events: false,
					receive_acknowledgments: false,
					receive_lifecycle_events: false,
				},
			}),
			signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(CONNECT_TIMEOUT_MS)]),
		});

		const body: any = await response.json().catch(() => undefined);
		if (!response.ok || typeof body?.url !== 'string') {
			// 401: bad key. 429: the account has no free live session left (one per participant is used).
			const details = [body?.message, ...(Array.isArray(body?.validation_errors) ? body.validation_errors : [])].filter(Boolean);
			throw new Error(boundErrorText(`Gladia refused the session: HTTP ${response.status} ${details.map(String).join('; ')}`.trim()));
		}

		logger.info(`Created Gladia session ${body.id} for tag ${this.tag}`);
		return body.url;
	}

	private openWebSocket(url: string): Promise<void> {
		return new Promise((resolve, reject) => {
			const ws = new WsWebSocket(url, { handshakeTimeout: CONNECT_TIMEOUT_MS });
			this.ws = ws;

			ws.addEventListener('open', () => {
				if (this.ws !== ws) return;
				logger.info(`Gladia WebSocket connected for tag: ${this.tag}`);
				this.status = 'connected';
				resolve();
			});

			ws.addEventListener('message', (event) => {
				if (this.ws === ws) this.handleMessage(event.data);
			});

			ws.addEventListener('error', (event) => {
				const message = (event as { message?: string })?.message || 'WebSocket error';
				// Before 'open', connect() reports the failure
				reject(new Error(`WebSocket error: ${message}`));
				if (this.ws !== ws || this.status !== 'connected') return;
				logger.error(`Gladia WebSocket error for tag ${this.tag}: ${message}`);
				this.fail('websocket_error', 'WebSocket connection error');
			});

			ws.addEventListener('close', (event) => {
				reject(new Error(`WebSocket closed: code=${event.code} reason=${event.reason || 'none'}`));
				if (this.ws !== ws || this.status !== 'connected') return;
				// Gladia closes with 1000 after about 60 s without audio. The next audio opens a new session.
				logger.info(
					`Gladia WebSocket closed for tag ${this.tag}: code=${event.code} reason=${event.reason || 'none'} wasClean=${event.wasClean}`,
				);
				this.finishPending();
				this.close();
				this.onClosed?.();
			});
		});
	}

	private handleMessage(data: any): void {
		let message;
		try {
			message = JSON.parse(data);
		} catch (parseError) {
			logger.error(`Failed to parse Gladia message as JSON for tag ${this.tag}: ${describeParseFailure(parseError, data)}`);
			return;
		}

		if (message.type === 'transcript') {
			this.handleTranscript(message.data);
		} else if (message.type === 'error' || message.error) {
			logger.error(`Gladia sent error message for ${this.tag}: ${describeErrorFrame(message)}`);
			this.fail('api_error', boundErrorText(message.error?.message || message.data?.message || describeErrorFrame(message)));
		} else {
			logger.debug(`Ignoring Gladia message for ${this.tag}: ${message.type}`);
		}
	}

	private handleTranscript(data: any): void {
		const text = String(data?.utterance?.text ?? '').trim();
		const id = String(data?.id);

		if (this.pending && this.pending.id !== id) {
			this.finishPending();
		}
		if (!text) {
			if (data?.is_final) this.finishPending();
			return;
		}

		this.pending ??= { id, messageId: randomUUID(), startedAt: Date.now(), text };
		this.pending.text = text;
		this.pending.language = data.utterance.language || undefined;

		if (data.is_final) {
			this.finishPending();
		} else {
			this.onInterimTranscription?.(this.createTranscriptionMessage(this.pending, true));
		}
	}

	/** Emits the pending utterance as a final. Without a final from Gladia, that is its last interim. */
	private finishPending(): void {
		const utterance = this.pending;
		this.pending = undefined;
		if (utterance) {
			this.onCompleteTranscription?.(this.createTranscriptionMessage(utterance, false));
		}
	}

	private fail(errorType: string, message: string): void {
		this.writeErrorMetric(errorType);
		// The text already received would be lost with the stream, so emit it first
		this.finishPending();
		this.onError?.(errorType, message);
		this.close();
		this.status = 'failed';
	}

	private writeErrorMetric(errorType: string): void {
		writeMetric(undefined, { name: 'gladia_api_error', worker: 'opus-transcriber-proxy', errorType });
	}

	private createTranscriptionMessage(utterance: PendingUtterance, isInterim: boolean): TranscriptionMessage {
		return {
			transcript: [{ text: utterance.text }],
			is_interim: isInterim,
			...(utterance.language && !isInterim ? { language: utterance.language } : {}),
			message_id: utterance.messageId,
			type: 'transcription-result',
			event: 'transcription-result',
			participant: this.participantInfo,
			timestamp: isInterim ? Date.now() : utterance.startedAt,
		};
	}
}
