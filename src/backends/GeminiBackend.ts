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
 * Google Gemini transcription backend.
 *
 * Uses the dedicated speech-to-text model `gemini-transcribe-live-1` over the Gemini Live API
 * (BidiGenerateContent WebSocket). The model only transcribes: the setup asks for
 * `inputAudioTranscription`, and the server answers with
 * - `serverContent.interimInputTranscription.text`: the text of the current utterance so far,
 * - `serverContent.inputTranscription.{text, languageCode}`: the final text of the utterance,
 * - `voiceActivity.type` (`ACTIVITY_START` / `ACTIVITY_END`): the server VAD.
 *
 * Audio is 16 kHz mono PCM (`audio/pcm;rate=16000`). `realtimeInput.audioStreamEnd` makes the server
 * finalize the pending utterance at once; the session stays open after it.
 *
 * One connection is limited to 10 minutes. The backend therefore replaces its connection before
 * that (make before break): it opens a new connection, moves the audio to it once its setup is
 * complete, and flushes the old one with `audioStreamEnd`. The old connection can still deliver the
 * final of the utterance that was in progress; it is closed after that, or after a short drain time.
 */

import { config } from '../config';
import logger from '../logger';
import { boundErrorText, describeErrorFrame, describeParseFailure } from '../errorFrame';
import type { TranscriptionBackend, BackendConfig, AudioFormat } from './TranscriptionBackend';
import type { TranscriptionMessage } from '../transcriberproxy';
import { writeMetric } from '../metrics';
import { unrefTimer } from '../translate/timers';

const GEMINI_WS_BASE =
	'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

/** The Live API takes 16 kHz (or 8 kHz) 16-bit mono PCM. */
const GEMINI_SAMPLE_RATE = 16000;

/** The most terms that `inputAudioTranscription.customVocabulary` takes. */
const MAX_CUSTOM_VOCABULARY = 1000;
/** How long a new connection may take to confirm its setup. */
const SETUP_TIMEOUT_MS = 10_000;
/** After a hard rotation deadline, rotate even in the middle of an utterance. */
const HARD_ROTATE_GRACE_MS = 60_000;
/** How long a replaced connection may still deliver the final of its last utterance. */
const DRAIN_TIMEOUT_MS = 5_000;
/** Delay before another attempt when the replacement connection failed to open. */
const ROTATE_RETRY_MS = 5_000;

type Status = 'pending' | 'connected' | 'failed' | 'closed';

/** One Live API WebSocket. The backend has one active connection and, while it rotates, a second one. */
interface GeminiSocket {
	id: number;
	ws: WebSocket;
	ready: boolean;
	/** Between ACTIVITY_START and ACTIVITY_END of the server VAD. */
	inActivity: boolean;
	/** Replaced by a newer connection; only its last final is still expected. */
	retiring: boolean;
	/** close() was called on it: its error and close events are expected. */
	closing: boolean;
	/** Ids are stable across the interims and the final of one utterance. */
	utteranceId?: string;
	/** Speech started (ACTIVITY_START or an interim) and its final has not arrived yet. */
	awaitingFinal: boolean;
	drainTimer?: ReturnType<typeof setTimeout>;
	/** Frames are handled one after the other: decoding a Blob is async, and the order matters. */
	inbox: Promise<void>;
}

export class GeminiBackend implements TranscriptionBackend {
	private status: Status = 'pending';
	private backendConfig?: BackendConfig;
	private participantInfo: any;
	private tag: string;

	private active?: GeminiSocket;
	/** The replacement connection while it waits for its setupComplete. */
	private next?: GeminiSocket;
	private retiring = new Set<GeminiSocket>();
	private socketCounter = 0;

	private rotateWanted = false;
	/** A rotation after the hard deadline or a goAway: a retry does not wait for a pause. */
	private rotateUrgent = false;
	private softRotateTimer?: ReturnType<typeof setTimeout>;
	private hardRotateTimer?: ReturnType<typeof setTimeout>;
	private rotateRetryTimer?: ReturnType<typeof setTimeout>;

	onInterimTranscription?: (message: TranscriptionMessage) => void;
	onCompleteTranscription?: (message: TranscriptionMessage) => void;
	onError?: (errorType: string, errorMessage: string) => void;
	onClosed?: () => void;

	constructor(tag: string, participantInfo: any) {
		this.tag = tag;
		this.participantInfo = participantInfo;
	}

	async connect(backendConfig: BackendConfig): Promise<void> {
		this.backendConfig = backendConfig;

		if (!config.gemini?.apiKey) {
			throw new Error('GEMINI_API_KEY not configured');
		}

		try {
			// close() during the setup closes the socket, so `ready` rejects and connect() throws.
			const { socket, ready } = this.openSocket();
			this.active = socket;
			await ready;
		} catch (error) {
			if (this.status !== 'closed') this.status = 'failed';
			this.closeAll();
			throw error;
		}
		this.status = 'connected';
		this.scheduleRotation();
	}

	async sendAudio(audioBase64: string): Promise<void> {
		const socket = this.active;
		if (!socket || this.status !== 'connected' || !socket.ready) {
			throw new Error(`Cannot send audio: connection not ready (status: ${this.status})`);
		}
		socket.ws.send(
			JSON.stringify({
				realtimeInput: {
					audio: { data: audioBase64, mimeType: `audio/pcm;rate=${GEMINI_SAMPLE_RATE}` },
				},
			}),
		);
	}

	/**
	 * The audio went idle: make the server finalize the pending utterance now. The session stays
	 * open. Audio that arrives right after this can be missed until the server VAD detects speech
	 * again, which is fine here because the stream is idle.
	 */
	forceCommit(): void {
		if (this.active?.ready && this.status === 'connected') {
			logger.debug(`Force commit for Gemini backend ${this.tag}: sending audioStreamEnd`);
			this.sendStreamEnd(this.active);
		}
	}

	updatePrompt(_prompt: string): void {
		// The transcription model takes no prompt (only custom vocabulary, at setup).
	}

	close(): void {
		logger.debug(`Closing Gemini backend for tag: ${this.tag}`);
		this.status = 'closed';
		this.closeAll();
	}

	getStatus(): Status {
		return this.status;
	}

	getDesiredAudioFormat(_inputFormat: AudioFormat): AudioFormat {
		return { encoding: 'l16', sampleRate: GEMINI_SAMPLE_RATE };
	}

	// ---- connections -------------------------------------------------------------------------

	/**
	 * Opens a connection. `ready` resolves when the server has confirmed the setup, and rejects if
	 * the connection fails before that. Throws if the WebSocket cannot be created.
	 */
	private openSocket(): { socket: GeminiSocket; ready: Promise<void> } {
		let ws: WebSocket;
		try {
			// Google's own SDK sends the key in the query string too; logs get only the endpoint.
			ws = new WebSocket(`${GEMINI_WS_BASE}?key=${encodeURIComponent(config.gemini.apiKey)}`);
		} catch (error) {
			logger.error(`Failed to create Gemini WebSocket connection for tag ${this.tag}:`, error);
			this.metric('connection_failed');
			throw error;
		}
		ws.binaryType = 'arraybuffer'; // the server sends JSON in binary frames
		const socket: GeminiSocket = {
			id: ++this.socketCounter,
			ws,
			ready: false,
			inActivity: false,
			retiring: false,
			closing: false,
			awaitingFinal: false,
			inbox: Promise.resolve(),
		};
		const ready = new Promise<void>((resolve, reject) => {
			let settled = false;
			const setupTimer = setTimeout(() => {
				if (!socket.closing) this.metric('setup_timeout');
				fail(new Error(`Gemini setup not confirmed within ${SETUP_TIMEOUT_MS} ms`));
				this.closeSocket(socket);
			}, SETUP_TIMEOUT_MS);
			unrefTimer(setupTimer);
			const fail = (error: Error) => {
				if (!settled) {
					settled = true;
					clearTimeout(setupTimer);
					reject(error);
				}
			};

			logger.debug(`Opening Gemini WebSocket #${socket.id} to ${GEMINI_WS_BASE} for tag: ${this.tag}`);

			ws.addEventListener('open', () => {
				logger.info(`Gemini WebSocket #${socket.id} opened for tag: ${this.tag}`);
				this.sendSetup(socket);
			});

			const onMessage = async (data: unknown) => {
				const message = await this.parseMessage(data);
				if (message === undefined || this.status === 'closed') return;
				if (message.setupComplete !== undefined && !socket.ready) {
					if (settled) return; // the setup timed out
					socket.ready = true;
					logger.info(`Gemini setup complete for tag ${this.tag} (connection #${socket.id})`);
					settled = true;
					clearTimeout(setupTimer);
					resolve();
					return;
				}
				if (message.error) {
					logger.error(`Gemini API error for ${this.tag}: ${describeErrorFrame(message)}`);
					this.metric('api_error');
					const text = boundErrorText(message.error.message || describeErrorFrame(message));
					if (!settled) {
						fail(new Error(text));
					} else if (socket === this.active) {
						this.onError?.('api_error', text);
					}
					return;
				}
				this.handleMessage(socket, message);
			};
			ws.addEventListener('message', (event) => {
				socket.inbox = socket.inbox
					.then(() => onMessage(event.data))
					.catch((error) => {
						// Usually an exception in a transcription callback. The stack frames carry no transcript text.
						const frames = (error as Error)?.stack?.split('\n').slice(1, 6).join('\n') ?? '';
						logger.error(
							`Failed to handle a Gemini message for tag ${this.tag}: ${(error as Error)?.name ?? 'Error'}: ${boundErrorText((error as Error)?.message ?? error)}\n${frames}`,
						);
						this.metric('handler_exception');
					});
			});

			ws.addEventListener('error', (event) => {
				const errorMessage = (event as { message?: string })?.message || 'WebSocket error';
				if (socket.closing) {
					// close() on a connection that is still opening fires an error event too.
					logger.debug(`Gemini WebSocket #${socket.id} error after close() for tag ${this.tag}: ${errorMessage}`);
				} else {
					logger.error(`Gemini WebSocket #${socket.id} error for tag ${this.tag}: ${errorMessage}`);
					this.metric('websocket_error');
				}
				if (!settled) {
					fail(new Error(`WebSocket error: ${errorMessage}`));
				}
			});

			ws.addEventListener('close', (event) => {
				const description = `code=${event.code} reason=${boundErrorText(event.reason) || 'none'} wasClean=${event.wasClean}`;
				// A close that we did not ask for, of the connection in use, ends the backend.
				const unexpected = !socket.closing && socket === this.active && this.status !== 'closed';
				if (unexpected) {
					logger.warn(`Gemini WebSocket #${socket.id} closed by the server for tag ${this.tag}: ${description}`);
				} else {
					logger.info(`Gemini WebSocket #${socket.id} closed for tag ${this.tag}: ${description}`);
				}
				socket.ready = false;
				if (!settled) {
					if (!socket.closing) this.metric('setup_closed');
					fail(new Error(`Gemini WebSocket closed during setup: ${description}`));
					return;
				}
				if (unexpected) this.metric('closed');
				this.onSocketClosed(socket);
			});
		});
		return { socket, ready };
	}

	private sendSetup(socket: GeminiSocket): void {
		const model = this.backendConfig?.model || config.gemini.model;
		const transcription: Record<string, unknown> = {};
		const languageCodes = this.backendConfig?.language ? [this.backendConfig.language] : (config.gemini.languageCodes ?? []);
		if (languageCodes.length > 0) {
			transcription.languageCodes = languageCodes;
		}
		const vocabulary = config.gemini.customVocabulary ?? [];
		if (vocabulary.length > MAX_CUSTOM_VOCABULARY) {
			logger.warn(`GEMINI_CUSTOM_VOCABULARY has ${vocabulary.length} terms; the API takes ${MAX_CUSTOM_VOCABULARY}, the rest are not sent`);
		}
		if (vocabulary.length > 0) {
			transcription.customVocabulary = vocabulary.slice(0, MAX_CUSTOM_VOCABULARY);
		}
		const setup = {
			setup: {
				model: `models/${model}`,
				generationConfig: { responseModalities: ['TEXT'] },
				inputAudioTranscription: transcription,
			},
		};
		const setupString = JSON.stringify(setup);
		logger.debug(`Sending Gemini setup for tag ${this.tag} (connection #${socket.id}): ${setupString}`);
		socket.ws.send(setupString);
	}

	private sendStreamEnd(socket: GeminiSocket): void {
		try {
			socket.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
		} catch (error) {
			logger.debug(`Could not send audioStreamEnd on Gemini connection #${socket.id} for tag ${this.tag}: ${String(error)}`);
		}
	}

	private onSocketClosed(socket: GeminiSocket): void {
		if (socket.drainTimer) clearTimeout(socket.drainTimer);
		this.retiring.delete(socket);
		if (socket === this.next) {
			logger.warn(`Gemini replacement connection #${socket.id} for tag ${this.tag} closed before use`);
			this.next = undefined;
			return;
		}
		if (socket !== this.active) {
			return; // a retired connection
		}
		this.active = undefined;
		if (this.status === 'closed') {
			return;
		}
		this.status = 'failed';
		this.closeAll();
		this.onClosed?.();
	}

	private closeSocket(socket: GeminiSocket | undefined): void {
		if (!socket) return;
		socket.closing = true;
		if (socket.drainTimer) clearTimeout(socket.drainTimer);
		try {
			socket.ws.close();
		} catch {
			// already closed
		}
	}

	private closeAll(): void {
		this.clearRotationTimers();
		const sockets = [this.active, this.next, ...this.retiring];
		this.active = undefined;
		this.next = undefined;
		this.retiring.clear();
		for (const socket of sockets) this.closeSocket(socket);
	}

	// ---- rotation (the 10-minute limit) -----------------------------------------------------------

	private clearRotationTimers(): void {
		if (this.softRotateTimer) clearTimeout(this.softRotateTimer);
		if (this.hardRotateTimer) clearTimeout(this.hardRotateTimer);
		if (this.rotateRetryTimer) clearTimeout(this.rotateRetryTimer);
		this.softRotateTimer = this.hardRotateTimer = this.rotateRetryTimer = undefined;
		this.rotateWanted = false;
		this.rotateUrgent = false;
	}

	/** Arms the timers for the active connection: rotate at the next pause after the soft limit. */
	private scheduleRotation(): void {
		this.clearRotationTimers();
		const after = config.gemini.rotateAfterMs;
		if (!(after > 0)) return;
		this.softRotateTimer = setTimeout(() => {
			this.rotateWanted = true;
			if (!this.active?.inActivity) this.rotate('soft limit, no speech');
		}, after);
		this.hardRotateTimer = setTimeout(() => this.rotate('hard limit', true), after + HARD_ROTATE_GRACE_MS);
		unrefTimer(this.softRotateTimer);
		unrefTimer(this.hardRotateTimer);
	}

	/** Opens a replacement connection. `urgent`: a retry after a failure does not wait for a pause in speech. */
	private rotate(reason: string, urgent = false): void {
		if (urgent) this.rotateUrgent = true;
		if (this.status !== 'connected' || this.next) return;
		logger.info(`Rotating Gemini connection for tag ${this.tag}: ${reason}`);
		let opened: { socket: GeminiSocket; ready: Promise<void> };
		try {
			opened = this.openSocket();
		} catch (error) {
			this.retryRotation(error);
			return;
		}
		const socket = opened.socket;
		this.next = socket;
		opened.ready.then(
			() => {
				if (this.status !== 'connected' || this.next !== socket) {
					this.closeSocket(socket);
					return;
				}
				this.next = undefined;
				const old = this.active;
				this.active = socket;
				this.scheduleRotation();
				if (old) this.retire(old);
				writeMetric(undefined, { name: 'gemini_connection_rotated', worker: 'opus-transcriber-proxy' });
			},
			(error) => {
				if (this.next !== socket) return;
				this.next = undefined;
				this.closeSocket(socket);
				this.retryRotation(error);
			},
		);
	}

	/**
	 * Tries the rotation again after a delay. Before the hard deadline, the retry waits for a pause in
	 * speech like the first attempt, so that it does not cut an utterance in two.
	 */
	private retryRotation(error: unknown): void {
		if (this.status !== 'connected') return;
		logger.warn(
			`Gemini replacement connection for tag ${this.tag} failed: ${boundErrorText((error as Error)?.message ?? error)}; retrying in ${ROTATE_RETRY_MS} ms`,
		);
		this.metric('rotation_failed');
		if (this.rotateRetryTimer) clearTimeout(this.rotateRetryTimer);
		this.rotateRetryTimer = setTimeout(() => {
			this.rotateRetryTimer = undefined;
			this.rotateWanted = true;
			if (this.rotateUrgent || !this.active?.inActivity) this.rotate('retry');
		}, ROTATE_RETRY_MS);
		unrefTimer(this.rotateRetryTimer);
	}

	/**
	 * Flushes a replaced connection and closes it once its last final is in, or after a drain time.
	 * The final of a pending utterance may come after its ACTIVITY_END, so the connection stays open
	 * while speech started on it and its final has not arrived.
	 */
	private retire(socket: GeminiSocket): void {
		socket.retiring = true;
		this.retiring.add(socket);
		this.sendStreamEnd(socket);
		socket.drainTimer = setTimeout(() => this.closeRetired(socket), DRAIN_TIMEOUT_MS);
		unrefTimer(socket.drainTimer);
	}

	private closeRetired(socket: GeminiSocket): void {
		this.retiring.delete(socket);
		this.closeSocket(socket);
	}

	// ---- messages ------------------------------------------------------------------------------

	private async parseMessage(data: unknown): Promise<any | undefined> {
		let text: string | undefined;
		try {
			if (typeof data === 'string') {
				text = data;
			} else if (data instanceof ArrayBuffer) {
				text = new TextDecoder().decode(data);
			} else if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) {
				text = data.toString('utf-8');
			} else if (typeof Blob !== 'undefined' && data instanceof Blob) {
				text = await data.text();
			} else if (typeof data === 'object' && data !== null) {
				return data;
			} else {
				logger.error(`Unsupported Gemini message data type for tag ${this.tag}: ${typeof data}`);
				return undefined;
			}
			return JSON.parse(text);
		} catch (error) {
			logger.error(`Failed to parse Gemini message as JSON for tag ${this.tag}: ${describeParseFailure(error, text)}`);
			return undefined;
		}
	}

	private handleMessage(socket: GeminiSocket, message: any): void {
		const content = message.serverContent;
		const interim = content?.interimInputTranscription;
		const final = content?.inputTranscription;

		if (interim && typeof interim.text === 'string') {
			const text = interim.text.trim();
			if (text) {
				socket.utteranceId ??= crypto.randomUUID();
				socket.awaitingFinal = true;
				// A replaced connection sends only its final: its interims would interleave with the new connection's.
				if (!socket.retiring) this.onInterimTranscription?.(this.createTranscriptionMessage(text, socket.utteranceId, true));
			}
		}

		if (final && typeof final.text === 'string') {
			const text = final.text.trim();
			const id = socket.utteranceId ?? crypto.randomUUID();
			socket.utteranceId = undefined;
			socket.awaitingFinal = false;
			if (text) {
				logger.debug(`Received final transcription from Gemini for ${this.tag}: ${text}`);
				this.onCompleteTranscription?.(this.createTranscriptionMessage(text, id, false, final.languageCode || undefined));
			}
			if (socket.retiring) {
				this.closeRetired(socket);
				return;
			}
		}

		const activity = message.voiceActivity?.type;
		if (activity === 'ACTIVITY_START') {
			socket.inActivity = true;
			socket.awaitingFinal = true;
		} else if (activity === 'ACTIVITY_END') {
			socket.inActivity = false;
			if (socket.retiring) {
				// Speech that produced no words gets no final: the drain timer closes the connection then.
				if (!socket.awaitingFinal) this.closeRetired(socket);
			} else if (socket === this.active && this.rotateWanted) {
				this.rotate('soft limit, end of speech');
			}
		}

		if (message.goAway !== undefined && socket === this.active) {
			logger.info(`Gemini sent goAway for tag ${this.tag}: ${JSON.stringify(message.goAway)}`);
			this.rotate('goAway', true);
		}
	}

	private createTranscriptionMessage(text: string, messageId: string, isInterim: boolean, language?: string): TranscriptionMessage {
		return {
			transcript: [{ text }],
			is_interim: isInterim,
			...(language && { language }),
			message_id: messageId,
			type: 'transcription-result',
			event: 'transcription-result',
			participant: this.participantInfo,
			timestamp: Date.now(),
		};
	}

	private metric(errorType: string): void {
		writeMetric(undefined, { name: 'gemini_api_error', worker: 'opus-transcriber-proxy', errorType });
	}
}
