# opus-transcriber-proxy

Real-time WebSocket transcription proxy supporting multiple speech-to-text backends. Routes audio to OpenAI, Deepgram, Google Gemini, xAI, Mistral or Gladia and streams transcription results back to clients.

## Features

- **Multi-provider support** - OpenAI Realtime, Deepgram Nova, Google Gemini, xAI Grok, Mistral Voxtral, Gladia
- **Provider fallback** - Configurable priority order with automatic failover
- **Multi-participant sessions** - Single WebSocket handles multiple audio streams
- **Real-time streaming** - Interim and final transcription results
- **Flexible deployment** - Node.js standalone or Cloudflare Workers with Containers
- **Dispatcher integration** - Forward transcriptions to external services
- **Audio debugging** - Dump and replay WebSocket sessions

## Quick Start

```bash
# Install dependencies
npm install

# Build the native Opus addon (first time only)
git submodule update --init src/OpusDecoder/opus
npm run build:native

# Set API key(s)
export OPENAI_API_KEY=sk-...
# or
export DEEPGRAM_API_KEY=...

# Start server
npm run dev
```

Connect via WebSocket:
```
ws://localhost:8080/transcribe?sessionId=test&sendBack=true
```

With tags (for provider-specific features like Deepgram tagging):
```
ws://localhost:8080/transcribe?sessionId=test&sendBack=true&tag=production&tag=region-us
```

## Installation

### Prerequisites

- Node.js 22+
- A C/C++ toolchain for the native Opus addon: a C/C++ compiler, `make`, and
  `python3` (node-gyp). macOS: `xcode-select --install`. Debian/Ubuntu:
  `apt-get install build-essential python3`.
- The libopus submodule: `git submodule update --init src/OpusDecoder/opus`.

(No Emscripten — Opus is compiled natively, not to WebAssembly.)

### Build

```bash
npm install
git submodule update --init src/OpusDecoder/opus
npm run build       # Build the native Opus addon + esbuild bundle
```

### Docker

```bash
npm run docker:build
npm run docker:run
```

## Configuration

Set environment variables or use a `.env` file:

### Provider Selection

| Variable | Default | Description |
|----------|---------|-------------|
| `PROVIDERS_PRIORITY` | `openai,deepgram,gemini` | Provider priority order |

### API Keys

| Variable | Description |
|----------|-------------|
| `OPENAI_API_KEY` | OpenAI API key |
| `DEEPGRAM_API_KEY` | Deepgram API key |
| `GEMINI_API_KEY` | Google Gemini API key |
| `XAI_API_KEY` | xAI API key |
| `MISTRAL_API_KEY` | Mistral API key (Voxtral realtime) |
| `GLADIA_API_KEY` | Gladia API key |

### Provider Options

| Variable | Default | Description |
|----------|---------|-------------|
| `OPENAI_MODEL` | `gpt-4o-mini-transcribe` | OpenAI model |
| `DEEPGRAM_MODEL` | `nova-2` | Deepgram model |
| `DEEPGRAM_LANGUAGE` | `multi` | Language code or `multi` for auto |
| `DEEPGRAM_ENCODING` | `opus` | `opus` (pass raw Opus/Ogg through) or `linear16` (decode to PCM) |
| `DEEPGRAM_MIP_OPT_OUT` | `false` | `true` opts out of Deepgram's Model Improvement Program (adds `mip_opt_out=true`). Overridable per-connection via the `deepgram_mip_opt_out` URL query param. See https://dpgr.am/deepgram-mip |
| `GEMINI_MODEL` | `gemini-transcribe-live-1` | Gemini transcription model (Live API) |
| `GEMINI_LANGUAGE_CODES` | (auto) | Comma-separated BCP-47 hints (e.g. `en-US,bg-BG`); omit for auto-detect with code-switching |
| `GEMINI_CUSTOM_VOCABULARY` | (none) | Comma-separated terms to bias recognition to. A term cannot contain a comma. The API takes up to 1000 terms; only the first 1000 are sent, with a warning at startup |
| `GEMINI_ROTATE_AFTER_MS` | `480000` | Replace the Live API connection (10-minute limit) after this time, at a pause in speech. `0` disables the timed replacement (a `goAway` from the server still replaces the connection). Other values are moved into `60000`..`500000` with a warning |
| `MISTRAL_MODEL` | `voxtral-mini-transcribe-realtime-3` | Mistral Voxtral realtime model |
| `GLADIA_MODEL` | `solaria-3` | Gladia live model |
| `GLADIA_API_URL` | `https://eu.api.gladia.io` | Gladia API host |
| `GLADIA_LANGUAGES` | (auto) | Comma-separated two-letter codes to expect (e.g. `en,fr`) when the connection names no language; several turn on code-switching; omit for auto-detect |
| `GLADIA_ENDPOINTING` | `0.3` | Seconds of silence (0.01 to 10) before Gladia ends an utterance |
| `XAI_LANGUAGE` | (auto) | Language code (e.g. `en`, `fr`); omit for auto-detect |
| `XAI_DIARIZE` | `false` | Enable speaker diarization |
| `XAI_INCLUDE_LANGUAGE` | `false` | Append detected language to transcript text (e.g. `Hello [English]`) |
| `XAI_SMART_TURN` | `0.5` | Turn-end confidence threshold (0.0–1.0) |
| `XAI_SMART_TURN_TIMEOUT` | `500` | Max silence ms before forced turn end |
| `XAI_GRANULAR_FINALS` | `false` | Roll-own granular finalization — commit a stable prefix incrementally instead of one final per turn (fixes long-turn-vs-acks ordering). Overridable per-connection via the `xai_granular_finals` URL query param |
| `XAI_GRANULAR_STABILITY_MS` | `1000` | Debounce window: a word freezes after this many ms unchanged (per-connection: `xai_granular_stability_ms`) |
| `XAI_GRANULAR_GUARD_WORDS` | `3` | Volatile words held back at the growing edge (per-connection: `xai_granular_guard_words`) |
| `XAI_GRANULAR_MIN_WORDS` | `5` | Frozen words batched into segments of at least this size (or at a sentence end) |
| `XAI_MAX_TURN_MS` | `4000` | Longest a turn may go without a final in the default (one final per turn) mode. xAI commits a turn's segments with `is_final` as it goes but only its end-of-turn `speech_final` yields a final, and a `speech_final` needs `endpointing` ms of silence, so a continuous speaker may never get one. Once a turn is this old its committed segments are emitted as a final and the `speech_final` later emits only the rest. `0` disables the cap and the word budget below |
| `XAI_IDLE_TURN_END_GRACE_MS` | `3000` | With the long-turn cap on: how long after the idle flush to wait for xAI's `speech_final` before ending the turn without it (flushing what xAI committed). xAI answers the `finalize` flush within ~0.15s, the older silence injection within ~0.5s, when it answers at all |
| `XAI_ENCODING` | `l16` | What the proxy sends xAI: `l16` decodes the client's Opus to 16 kHz PCM; `opus` passes the client's raw Opus packets through unchanged (one per frame), saving a decode per participant and the PCM bandwidth to xAI. Verified to give the same transcript, speaker labels and timestamps as PCM. Ogg-encapsulated input is still decoded. Mono- and stereo-encoded packets both pass (a one-channel Opus decoder downmixes stereo itself); the decoder's packet-loss concealment is bypassed |
| `XAI_IDLE_FLUSH` | `finalize` | How the trailing utterance is finalized when a participant goes idle: `finalize` sends xAI's `{"type":"finalize"}` message (speech_final in ~0.15 s, stream stays open); `silence` injects `endpointing` + 300 ms of PCM silence instead, the older method, `l16` only |
| `XAI_TURN_SOFT_MAX_WORDS` | `20` | Word budget for the long-turn cap: the held segments are released as a final once they hold at least this many words and the last one ends a sentence, so blocks are caption-sized instead of whatever the clock accumulated. `0` disables this rule |
| `XAI_TURN_HARD_MAX_WORDS` | `35` | Hard ceiling for the long-turn cap: the held segments are released once they hold this many words regardless, what is held is released before a segment that would take it past the ceiling, and a single committed segment or a turn end longer than this is cut into pieces at its longest inter-word pause (xAI's word timestamps), else at a sentence end (with no timestamps and no sentence end in range it goes out whole). `0` disables size-based release and splitting |
| `XAI_STT_URL` | `wss://api.x.ai/v1/stt` | Override STT endpoint |
| `XAI_STT_ENDPOINTS` | (unset) | JSON object that maps endpoint names to `wss://` URLs, for example `{"eu":"wss://eu-west-1.api.x.ai/v1/stt"}`. A connection with the URL parameter `xai_stt_endpoint=<name>` uses that entry instead of `XAI_STT_URL`. A name that is not in the map, or a connection whose provider is not xAI, closes the socket with 1002. A resumed session that names a different endpoint than it was created with also closes with 1002. An empty or malformed name gets HTTP 400. It never falls back to `XAI_STT_URL`. A name has 1 to 32 characters of `a-z`, `0-9` and hyphen, and the first is a letter or digit. The URL parameter is lower-cased, and the names in the map are not, so an entry named `EU` is dropped. Each URL has no credentials, query or fragment. In wrangler `vars`, the value can be a string or a JSON object. A KV override on Cloudflare needs each URL to be on `x.ai` |
| `XAI_CONNECT_ATTEMPTS` | `4` | Handshake attempts before a connect is reported failed. Every rejected upgrade is retried except an auth failure (401/403), as is a pre-open transport error; only 401/403 and a malformed `XAI_STT_URL` fail fast (a denylist: 404 was on the old fail-fast allowlist when xAI answered 404 fleet-wide on 2026-09-22) |
| `XAI_CONNECT_BACKOFF_MS` | `250` | Base delay between handshake retries; doubles per attempt (±25% jitter, capped at 4s). A `Retry-After` on the rejection takes precedence, capped at the same 4s. When all attempts fail, the next delay is left as a process-wide cooldown that the next xAI connect waits out first |

### Server

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `8080` | Listen port |
| `HOST` | `0.0.0.0` | Listen address |
| `DEBUG` | `false` | Enable debug logging |
| `FORCE_COMMIT_TIMEOUT` | `2` | Seconds before finalizing pending audio |

### Translation (`/translate`)

Speech-to-speech translation, through one of three providers: OpenAI's realtime translations
endpoint (`gpt-realtime-translate`, the default), xAI's (`grok-realtime-translation-fast`), or
Google's `gemini-4-live-translate` on the Gemini Live API. The deployment picks a default with
`TRANSLATION_PROVIDER`; a connection can pick another with the `provider` URL parameter
(`/translate?provider=xai`). A provider is available when its key is set; an upgrade that names an
unavailable one is refused. Differences that show: OpenAI accepts 13 target languages
(en, es, pt, fr, ja, ru, zh, de, ko, hi, id, vi, it) and emits a transcript final only at the end of
a talk; xAI accepts any BCP-47 tag, emits a final per source phrase (about 1.5 s after the phrase
ends, usually before its audio), bills wall-clock session time idle included, and drops a session
after ~5 min without audio, so the proxy closes an idle xAI direction itself (`TRANSLATION_IDLE_CLOSE_MS`)
and reopens it on the participant's next frame. Gemini accepts 78 target languages, copies the
speaker's voice by default, streams continuous audio like OpenAI, and caps a session at 60 minutes
(the proxy closes the session at a pause before the cap and reopens it on the next frame).

See [TRANSLATION_BACKENDS.md](TRANSLATION_BACKENDS.md) for the three speech-to-speech providers, their measured behaviour and how to add one.

| Variable | Default | Description |
|----------|---------|-------------|
| `ENABLE_TRANSLATE` | `true` | Enable the `/translate` endpoint (disabled → its WebSocket upgrade is rejected with 404) |
| `TRANSLATE_TRANSCRIPTS` | `true` | Emit target-language transcripts (`false` → translated audio only) |
| `TRANSLATION_PROVIDER` | `openai` | Speech-to-speech provider for connections that name none: `openai`, `xai` or `gemini` |
| `OPENAI_TRANSLATION_MODEL` | `gpt-realtime-translate` | OpenAI speech-to-speech translation model |
| `OPENAI_TRANSLATION_API_KEY` | (falls back to `OPENAI_API_KEY`) | Separate API key for OpenAI translation |
| `XAI_TRANSLATION_API_KEY` | (falls back to `XAI_API_KEY`) | API key for xAI translation; the team must have the realtime-translation entitlement (403 "not enabled for this team" otherwise). Unset → `xai` is unavailable |
| `XAI_TRANSLATION_URL` | `wss://api.x.ai/v1/realtime/translations` | xAI realtime translations endpoint |
| `XAI_TRANSLATION_VOICE` | (unset, xAI's default `Ara`) | xAI TTS voice id for the translated speech |
| `XAI_TRANSLATION_VOICES` | (unset) | Comma-separated xAI voice ids to spread speakers over; each source gets the voice its id hashes to, so it is the same across every connection. A voice xAI refuses is learned from its error and skipped from then on. Set, `XAI_TRANSLATION_VOICE` applies only once every voice of the list has been refused |
| `GEMINI_TRANSLATION_API_KEY` | (falls back to `GEMINI_API_KEY`) | API key (AI Studio) for Gemini translation. Unset → `gemini` is unavailable |
| `GEMINI_TRANSLATION_MODEL` | `gemini-4-live-translate` | Gemini live speech-to-speech translation model |
| `GEMINI_TRANSLATION_VOICE` | (unset: copy the speaker's voice) | Gemini prebuilt voice name (for example `Kore`) for every translated direction |
| `GEMINI_TRANSLATION_ECHO_TARGET_LANGUAGE` | `false` | `true`: Gemini speaks speech that is already in the target language again. `false`: it stays silent for such speech |
| `TRANSLATION_IDLE_CLOSE_MS` | (unset: never for OpenAI, `120000` for xAI, `100000` for Gemini) | Close a direction with no media for this long and reopen it on the next frame; `0` disables. The reopen costs the connect and the provider handshake (about 0.5 s measured on xAI, 0.3 s on Gemini) before the buffered first frames flush, so speech right after a pause longer than this arrives late, not lost; a lower value trades more of those delays for less idle billing |
| `TRANSLATION_USAGE_URL` | (unset) | Endpoint that receives translated-audio duration usage reports; unset → usage reporting is a no-op |
| `TRANSLATION_USAGE_REPORT_INTERVAL_MS` | `15000` | Interval between incremental usage reports for an open translation direction; `<= 0` reports only the final delta at close |
| `TRANSLATION_PACE_LEAD_MS` | unset: by the stream | How far ahead of real time (ms) translated audio may be released to the bridge. A provider may deliver a phrase in a burst far faster than real time (xAI; OpenAI and Gemini stream at about real time); a burst longer than a client's jitter buffer (about 4 s) is flushed by the client and only partly heard, so frames beyond the lead are released one per 20 ms instead. Unset, audio up to 1000 ms ahead of real time is forwarded as it arrives (OpenAI and Gemini), and a stream that runs further ahead is paced at 200 until it has stayed within 1000 ms of real time for 30 s. A value set here is a fixed lead for every stream. `0` disables pacing; a value from 1 to 19 is raised to 20 |
| `TRANSLATION_TALK_SILENCE_TIMEOUT_MS` | `350` | Silence (ms past projected media playout) before a translated "talk" ends and a `sending=false` notification is emitted to clients. Must exceed the 100 ms RtpTimestamper gap threshold; `<= 0` disables end-of-talk detection — unsafe on the translations endpoint (which sends no boundary event), where a talk would then never end until the connection closes |
| `SOURCE_IMAGE_TAG` | (unset) | Docker image tag the WASM Opus codec was sourced from. Set by the translate-Worker deploy (the only path that sets it in practice, since the codec is versioned independently of the worker code); the container leaves it unset because code and codec ship in one image. Whenever present in the environment it is surfaced as `sourceImageTag` in the `info` message so a code/WASM mismatch is visible against `gitHash`; not used at runtime |

### Text translation (`/transcribe`)

This feature translates the **text** from the transcriber into a set of target languages. It sends
the translations with the original transcript. It is not the same as `/translate` above, which
translates speech to speech.

Do not configure the target languages here. The bridge sends the set in the `sources` control event.
Jicofo makes the set from the languages that the participants request. Jicofo sends a new set each
time a participant changes the subtitle language. The proxy translates the final results only. It
does not translate interim results.

For each final result, the proxy makes one call for each target language. These calls run in
parallel. If one call is slow, or if it fails, the original transcript is not delayed and the other
languages are not stopped.

There are five providers. Four of them translate. One of them is for tests only.

| Provider | API | Context | Billing |
|----------|-----|---------|---------|
| `openai` | Chat Completions (`/v1/chat/completions`) | Yes | Per token |
| `xai` | Chat Completions (`https://api.x.ai/v1/chat/completions`) | Yes | Per token |
| `gemini` | Generative Language API (`generateContent`) | Yes | Per token |
| `google` | Cloud Translation v2 (dedicated machine translation) | **No** | Per character |
| `stub` | none — puts the target language before the text (`"hello"` → `"[FR] hello"`) | No | Free |

"Context" means that the provider gets the recent turns of the conversation with the text to
translate. One sentence alone is often not enough to select the correct pronoun, the correct gender
or the correct level of formality. The `google` provider works on one sentence at a time. It ignores
the history and the speaker labels.

The proxy selects the provider in the same way as for transcription. Set the order in
`TEXT_TRANSLATION_PROVIDERS_PRIORITY`. The first provider in the list that has an API key becomes
the default. Each connection can select a different provider with the `text_translation_provider`
URL parameter.

If the parameter gives a provider that is not valid or not available, the proxy writes an error
message and uses the default. The proxy does not close the connection. Text translation is an
addition to the session, and it must not stop transcription.

| Variable | Default | Description |
|----------|---------|-------------|
| `ENABLE_TEXT_TRANSLATION` | `false` | Translate final transcripts into the requested target languages. If this is `false`, the proxy ignores the requested languages and writes a log message |
| `TEXT_TRANSLATION_PROVIDERS_PRIORITY` | `openai,gemini,xai,google` | Provider order. The first available provider is the default. The providers that use context are first, because `google` cannot use context |
| `ENABLE_TEXT_TRANSLATION_STUB` | `false` | Make the `stub` provider available. Keep it `false` in a deployment |
| `TEXT_TRANSLATION_HISTORY_TURNS` | `6` | How many earlier final results to send as context. `0` disables the context |
| `TEXT_TRANSLATION_HISTORY_MAX_CHARS` | `2000` | Maximum total characters of the context. The proxy removes the oldest turns first |
| `TEXT_TRANSLATION_INCLUDE_SPEAKERS` | `true` | Send a speaker label with each turn (`Speaker 1`, `Speaker 2`). The label is a per-session number, not a display name. The proxy always removes the label from the translated text. Set this to `false` to keep the label out of the request also |
| `TEXT_TRANSLATION_TIMEOUT_MS` | `10000` | Timeout for one translation request. The proxy discards a translation that is too late |
| `TEXT_TRANSLATION_TEMPERATURE` | (unset) | `temperature` for the LLM providers. Unset means the model default, which is 1. A value of `0` makes the translations more repeatable, but the GPT-5 and Grok 4 model families reject a value that is not 1 |
| `TEXT_TRANSLATION_REASONING_EFFORT` | (unset) | `reasoning_effort` for the `openai` and `xai` providers. Use it if the configured model does reasoning by default |
| `TEXT_TRANSLATION_MAX_OUTPUT_TOKENS` | (unset) | `max_completion_tokens` for the `openai` and `xai` providers. Be careful: a reasoning model can use a small limit for reasoning tokens only, and then return no text |
| `TEXT_TRANSLATION_OPENAI_API_KEY` | (falls back to `OPENAI_API_KEY`) | Key for the `openai` provider |
| `TEXT_TRANSLATION_OPENAI_MODEL` | `gpt-4o-mini` | Model for the `openai` provider. Measured against the API: 0.5 s to 1.2 s for one translation, and no reasoning tokens. `gpt-5-nano` costs less per token, but it used ~750 reasoning tokens for the same prompt (~6 s) |
| `TEXT_TRANSLATION_OPENAI_URL` | `https://api.openai.com/v1/chat/completions` | Endpoint for the `openai` provider |
| `TEXT_TRANSLATION_XAI_API_KEY` | (falls back to `XAI_API_KEY`) | Key for the `xai` provider |
| `TEXT_TRANSLATION_XAI_MODEL` | `grok-4.20-0309-non-reasoning` | Model for the `xai` provider. This is the variant that does no reasoning. The Grok 4 reasoning models used 3 s to 17 s for one translation |
| `TEXT_TRANSLATION_XAI_URL` | `https://api.x.ai/v1/chat/completions` | Endpoint for the `xai` provider |
| `TEXT_TRANSLATION_GEMINI_API_KEY` | (falls back to `GEMINI_API_KEY`) | Key for the `gemini` provider |
| `TEXT_TRANSLATION_GEMINI_MODEL` | `gemini-3.5-flash-lite` | Model for the `gemini` provider. Measured against the API: 0.4 s to 0.8 s for one translation, with no thinking tokens. Do not use a 2.5 model. The API lists them, but it refuses them for a new key ("no longer available to new users") |
| `TEXT_TRANSLATION_GEMINI_BASE_URL` | `https://generativelanguage.googleapis.com` | Base URL for the `gemini` provider |
| `TEXT_TRANSLATION_GEMINI_THINKING_BUDGET` | (unset) | `thinkingConfig.thinkingBudget` for the `gemini` provider, where `0` disables thinking. This is the control for the 2.x models. A 3.x model rejects it with HTTP 400 |
| `TEXT_TRANSLATION_GEMINI_THINKING_LEVEL` | (unset) | `thinkingConfig.thinkingLevel` for the `gemini` provider (for example `low`). This is the control for the 3.x models. The default model does no thinking, so you do not usually need either control |
| `TEXT_TRANSLATION_GOOGLE_API_KEY` | (unset) | API key for the `google` provider. This must be a Google Cloud API key that has the Cloud Translation API enabled. There is **no** fallback to `GEMINI_API_KEY`, because Cloud Translation is a different API and a Gemini key is not valid for it |
| `TEXT_TRANSLATION_GOOGLE_CREDENTIALS_JSON` | (falls back to `GOOGLE_CREDENTIALS_JSON`) | Service-account JSON key for the `google` provider, as an alternative to the API key. Cloud Translation v2 also accepts an OAuth2 token, so a deployment that has a service account does not need a new API key. The API key has precedence if you set both. If you set neither, the `google` provider is not available |
| `TEXT_TRANSLATION_GOOGLE_URL` | `https://translation.googleapis.com/language/translate/v2` | Endpoint for the `google` provider |

### Dispatcher (Optional)

| Variable | Default | Description |
|----------|---------|-------------|
| `USE_DISPATCHER` | `false` | Enable dispatcher forwarding |
| `DISPATCHER_WS_URL` | (empty) | Dispatcher WebSocket URL |
| `DISPATCHER_HEADERS` | `{}` | Auth headers (JSON) |

See [DISPATCHER_INTEGRATION.md](DISPATCHER_INTEGRATION.md) for details.

### Observability (Optional)

| Variable | Default | Description |
|----------|---------|-------------|
| `OTLP_ENDPOINT` | (empty) | OTLP HTTP endpoint (disabled if empty) |
| `OTLP_ENV` | (empty) | Environment label |
| `OTLP_RESOURCE_ATTRIBUTES` | `{}` | Additional resource attributes (JSON) |
| `OTLP_HEADERS` | `{}` | Auth headers (JSON) |
| `OTLP_STALE_MARKER_SENDS` | `8` | When the container stops, it sends a stale marker for each metric series this number of times, each on a new connection. `0` disables the markers. See [OBSERVABILITY.md](OBSERVABILITY.md) |

See [OBSERVABILITY.md](OBSERVABILITY.md) for available metrics, queries, and authentication.

## WebSocket Protocol

### Connection

```
ws://host:port/transcribe?sessionId=xxx&sendBack=true
```

**Query Parameters:**

| Parameter | Default | Description |
|-----------|---------|-------------|
| `sessionId` | (required) | Session identifier |
| `sendBack` | `false` | Return final transcriptions |
| `sendBackInterim` | `false` | Return interim transcriptions |
| `provider` | (auto) | Override provider selection |
| `encoding` | `opus` | Audio encoding: `opus` or `ogg-opus` |
| `lang` | (auto) | Language hint |
| `tag` | (none) | Session tags (multiple values supported, max 128 chars each) |

### Client Messages

**Audio data:**
```json
{
  "event": "media",
  "media": {
    "tag": "participant-id",
    "chunk": "31456",
    "timestamp": "268460",
    "payload": "base64-encoded-audio"
  }
}
```
`chunk` and `timestamp` can each be a decimal string, as shown and as Jitsi Videobridge sends them, or a JSON
number. `chunk` is the packet's sequence number in its stream, and `timestamp` is its time on the 48 kHz RTP clock.
A packet whose `chunk` is not above the last one is dropped as late. A gap in `chunk` is a lost packet: it is
concealed only when the input is bare Opus and the provider gets decoded PCM. Ogg input and Opus that is passed
through to the provider get no concealment.

**Stream start** (optional, before the first `media` of a tag, and again when the stream starts again):
```json
{
  "event": "start",
  "start": {
    "tag": "participant-id",
    "mediaFormat": { "encoding": "opus", "sampleRate": 48000, "channels": 2 }
  }
}
```
It gives the audio format of the tag. It also starts the `chunk` numbering of the tag again, so the first packet
after it can have any `chunk`.

**Ping:**
```json
{"event": "ping", "id": 123}
```

### Server Messages

**Transcription result:**
```json
{
  "event": "transcription-result",
  "type": "transcription-result",
  "is_interim": false,
  "transcript": [{"text": "hello world", "confidence": 0.98}],
  "participant": {"id": "participant-id"},
  "timestamp": 1768341932000,
  "language": "en"
}
```

**Pong:**
```json
{"event": "pong", "id": 123}
```

## Supported Providers

| Provider | Features |
|----------|----------|
| **OpenAI** | Server VAD, confidence scores, streaming |
| **Deepgram** | Punctuation, diarization, code-switching, streaming |
| **Gemini** | Dedicated transcription model, interims, multilingual with code-switching |
| **xAI** | Smart turn detection, diarization, language auto-detect, streaming |
| **Mistral** | Voxtral realtime, multilingual, streaming |
| **Gladia** | Interims, language auto-detect, code-switching, streaming |

See [BACKENDS.md](BACKENDS.md) for detailed comparison and configuration.

## Deployment

### Node.js

```bash
npm start
```

### Docker

```bash
docker build -t opus-transcriber-proxy .
docker run -p 8080:8080 -e OPENAI_API_KEY=sk-... opus-transcriber-proxy
```

### Cloudflare Workers

```bash
npm run cf:deploy
```

See [CLOUDFLARE_DEPLOYMENT.md](CLOUDFLARE_DEPLOYMENT.md) for setup instructions.

#### Runtime config overrides (KV)

With a `CONFIG_KV` namespace bound, a KV entry can override a Worker variable without a release.
The key is `config:<VARIABLE>`. The value is a JSON object:

```json
{"value": 1200, "until": 1767268800000, "reason": "tuning"}
```

- `value` must have the type of the variable. `null` removes the variable, so its default applies.
- `until` is a Unix time in milliseconds. `-1` means no expiry.

```bash
wrangler kv key put config:XAI_ENDPOINTING '{"value":1200,"until":-1}' --namespace-id=<id> --remote
```

Only some variables can be overridden. `worker/vars.ts` lists every variable and marks the ones
KV can override, with their type. Secrets and provider selection cannot be overridden this way.
The Worker applies a change within 90 seconds, because KV and the Worker both cache the entries. A
container applies it the next time it starts.

The Worker logs an entry that is not valid and ignores it. If a KV read fails, the Worker keeps
the entries it read last and tries again after 5 seconds. It keeps them until KV answers again.
During a KV outage, an override that you delete stays in effect until KV recovers.

Write access to the KV namespace gives the same control as editing the Worker variables. For
example, an override can turn off an endpoint. KV cannot turn on the debug dumps of audio and
transcripts, an override of `DEEPGRAM_MIP_OPT_OUT` can only set it to `true`, and an override of an
xAI URL must name an `x.ai` host, so it cannot send the xAI key to another host. Give write access only
to the people who may deploy the Worker. See "Config overrides" in
[docs/claude/cloudflare.md](docs/claude/cloudflare.md) for the details.

## Development

```bash
npm run dev          # Dev server with hot reload
npm run test         # Run tests
npm run typecheck    # Type checking
```

### Project Structure

```
src/
├── server.ts              # HTTP/WebSocket server
├── transcriberproxy.ts    # Main proxy orchestration
├── OutgoingConnection.ts  # Per-participant backend handler
├── config.ts              # Configuration
├── backends/              # Transcription backends
│   ├── OpenAIBackend.ts
│   ├── DeepgramBackend.ts
│   └── GeminiBackend.ts
├── OpusDecoder/           # Native Opus decoder wrapper + addon loader
└── OpusEncoder/           # Native Opus encoder wrapper
native/                    # Native Opus N-API addon (libopus, built by node-gyp)
worker/
└── index.ts               # Cloudflare Worker entry
```

### Adding a Backend

1. Create `src/backends/YourBackend.ts` implementing `TranscriptionBackend`
2. Add configuration to `src/config.ts`
3. Register in `src/backends/BackendFactory.ts`

See [BACKENDS.md](BACKENDS.md) for the template and details.

## Debugging

### Dump WebSocket Messages

```bash
DUMP_WEBSOCKET_MESSAGES=true npm run dev
# Messages saved to /tmp/{sessionId}/media.jsonl
```

### Replay Recorded Session

```bash
node scripts/replay-dump.cjs media.jsonl "ws://localhost:8080/transcribe?sendBack=true"
```

To send extra request headers, set `REPLAY_HEADERS` to a JSON object. The script does not take headers as arguments, so credential values do not show in the process list:

```bash
REPLAY_HEADERS='{"X-Tenant":"foo"}' node scripts/replay-dump.cjs media.jsonl "ws://localhost:8080/transcribe?sendBack=true"
```

### Mix Recorded Audio

```bash
npm run mix-audio -- /tmp/session123/media.jsonl output.wav
```

See [WEBSOCKET_DUMP.md](WEBSOCKET_DUMP.md) and [AUDIO_MIXING.md](AUDIO_MIXING.md).

## Documentation

- [BACKENDS.md](BACKENDS.md) - Transcription provider details and comparison
- [TRANSLATION_BACKENDS.md](TRANSLATION_BACKENDS.md) - Speech-to-speech translation providers (`/translate`)
- [CLOUDFLARE_DEPLOYMENT.md](CLOUDFLARE_DEPLOYMENT.md) - Cloudflare setup
- [DISPATCHER_INTEGRATION.md](DISPATCHER_INTEGRATION.md) - External dispatcher
- [CONTAINER_ROUTING.md](CONTAINER_ROUTING.md) - Container routing modes
- [OBSERVABILITY.md](OBSERVABILITY.md) - Metrics and monitoring
- [WEBSOCKET_DUMP.md](WEBSOCKET_DUMP.md) - Message debugging
- [AUDIO_MIXING.md](AUDIO_MIXING.md) - Audio extraction tool

## License

Apache 2.0 (see `LICENSE`). Third-party components and their licences are listed in `NOTICE`:
the WASM Opus decoder shim is adapted from the MIT-licensed wasm-audio-decoders, and libopus
is a submodule under its own BSD-style licence.
