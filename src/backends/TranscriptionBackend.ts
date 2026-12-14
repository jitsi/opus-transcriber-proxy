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
 * Abstract interface for transcription backends
 *
 * This interface defines the contract that all transcription backends must implement.
 * Backends are responsible for:
 * - Establishing a connection to the transcription service
 * - Sending audio data for transcription
 * - Receiving transcription results (interim and final)
 * - Managing the connection lifecycle
 */

import type { TranscriptionMessage } from '../transcriberproxy';

import type { AudioFormat } from '../AudioFormat';
export type { AudioFormat };

export interface BackendConfig {
	/** Language hint for transcription (undefined = auto-detect) */
	language?: string;
	/** Custom prompt/instructions for the transcription model */
	prompt?: string;
	/** Model to use for transcription */
	model?: string;
	/** Tags to be sent to the backend (e.g., for Deepgram) */
	tags?: string[];
	/**
	 * Per-connection override for Deepgram's Model Improvement Program opt-out.
	 * undefined = use global config (DEEPGRAM_MIP_OPT_OUT); true/false overrides it.
	 */
	deepgramMipOptOut?: boolean;
	/**
	 * Per-connection xAI segmentation overrides (undefined = use global config).
	 * `xaiEndpointing`: silence ms before a final. `xaiSmartTurn`: end-of-turn
	 * confidence (0–1); when set, enables smart_turn. `xaiSmartTurnTimeout`: max
	 * silence ms before forcing speech_final (only used when smart_turn is enabled).
	 */
	xaiEndpointing?: number;
	xaiSmartTurn?: number;
	xaiSmartTurnTimeout?: number;
	/**
	 * Per-connection overrides for xAI consumer-side roll-own granular finalization
	 * (undefined = use global config). `xaiGranularFinals`: commit a stable prefix of the growing
	 * hypothesis incrementally instead of only on end-of-turn speech_final (fixes long-turn vs
	 * acks ordering). `xaiGranularStabilityMs`: debounce window before a word freezes.
	 * `xaiGranularGuardWords`: volatile words held back at the growing edge.
	 */
	xaiGranularFinals?: boolean;
	xaiGranularStabilityMs?: number;
	xaiGranularGuardWords?: number;
	/**
	 * Per-connection xAI STT endpoint (undefined = the default, XAI_STT_URL). The name of an entry
	 * in XAI_STT_ENDPOINTS. Never a URL: the caller can only pick a configured endpoint. An
	 * unconfigured name makes connect() fail, and does not fall back to the default.
	 */
	xaiSttEndpoint?: string;
}

export interface TranscriptionBackend {
	/**
	 * Initialize the backend connection
	 * @param config - Backend-specific configuration
	 * @returns Promise that resolves when connection is established
	 */
	connect(config: BackendConfig): Promise<void>;

	/**
	 * Send base64-encoded audio data to the backend
	 * Audio format is determined by getDesiredAudioFormat(): PCM (l16) or raw Opus/Ogg
	 * @param audioBase64 - Base64-encoded audio
	 */
	sendAudio(audioBase64: string): Promise<void>;

	/**
	 * Returns the audio format this backend wants to receive for a given input format.
	 * Backends that support raw Opus will mirror the input encoding ('opus' or 'ogg').
	 * All other backends request decoded PCM: encoding 'l16' at the rate that the provider takes.
	 * @param inputFormat - The audio format being provided by the client
	 * @returns The audio format this backend wants to receive
	 */
	getDesiredAudioFormat(inputFormat: AudioFormat): AudioFormat;

	/**
	 * Force the backend to commit/finalize pending audio and generate transcription
	 * Used when audio stream goes idle
	 */
	forceCommit(): void;

	/**
	 * Update the transcription prompt with additional context
	 * @param prompt - New prompt text (may include transcript history)
	 */
	updatePrompt(prompt: string): void;

	/**
	 * Close the backend connection
	 */
	close(): void;

	/**
	 * Get the current connection status
	 */
	getStatus(): 'pending' | 'connected' | 'failed' | 'closed';

	// Event callbacks - set by OutgoingConnection
	onInterimTranscription?: (message: TranscriptionMessage) => void;
	/**
	 * Reports a final transcription.
	 * @param midUtterance - When true, the final commits only part of an utterance
	 *   the provider is still transcribing (xAI's long-turn cap and granular
	 *   finals): the provider has not finalized the pending audio, so the owner
	 *   keeps its idle force-commit armed instead of treating the final as the end
	 *   of it. Defaults to false.
	 */
	onCompleteTranscription?: (message: TranscriptionMessage, midUtterance?: boolean) => void;
	/**
	 * Reports a backend error.
	 * @param recoverable - When true, the error is a transient stream-level
	 *   condition (e.g. xAI's "ASR stream timed out" on silence) and the
	 *   participant is still active; OutgoingConnection reconnects the backend
	 *   in place instead of tearing down the whole connection. Defaults to false
	 *   (fatal — close the connection).
	 */
	onError?: (errorType: string, errorMessage: string, recoverable?: boolean) => void;
	onClosed?: () => void;
}
