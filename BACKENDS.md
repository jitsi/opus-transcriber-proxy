# Transcription Backends

opus-transcriber-proxy uses an abstract backend system that allows you to choose different transcription services. This makes it easy to:
- Switch between providers
- Compare transcription quality across different services
- Add new transcription providers

## Available Backends

### OpenAI (Default)
Uses OpenAI's Realtime API for low-latency streaming transcription.

### OpenAI Custom
Re-uses the OpenAI Realtime API backend but connects to a custom WebSocket URL with per-request credentials. Useful for proxies, self-hosted compatible endpoints, or when different sessions need different API keys.

**How it works:**
- Identical to the `openai` backend in all respects (same protocol, same audio format, same session configuration)
- The WebSocket URL and API key are supplied per-request rather than from environment variables

**Per-request configuration:**
| Source | Parameter | Description |
|--------|-----------|-------------|
| URL query param | `openaiCustomUrl` | WebSocket URL to connect to (e.g. `wss://your-proxy/v1/realtime?intent=transcription`) |
| HTTP header | `X-Custom-Openai-Api-Key` | API key for authentication |

Both values are required; if either is missing the backend connection will fail.

**Configuration:**
```bash
# Enable the openai_custom provider (required)
ENABLE_OPENAI_CUSTOM_PROVIDER=true

# Require wss:// scheme for the openaiCustomUrl parameter (default: true)
# Set to false to allow unencrypted ws:// connections (not recommended in production)
OPENAI_CUSTOM_REQUIRE_WSS=false

# Optionally set openai_custom as the default provider
PROVIDERS_PRIORITY=openai_custom,openai,deepgram,gemini
```

**Usage (per-session via URL):**
```
ws://host/transcribe?sendBack=true&provider=openai_custom&openaiCustomUrl=wss://...
# Also pass the X-Custom-Openai-Api-Key HTTP header on the WebSocket upgrade request
```

The global `OPENAI_MODEL` and `OPENAI_TRANSCRIPTION_PROMPT` environment variables are used as defaults for model and prompt, same as for the `openai` provider.

**Features:**
- WebSocket-based streaming
- Interim and final transcriptions
- Server-side VAD (Voice Activity Detection)
- Low latency (~200-500ms)
- Confidence scores (via logprobs)
- Language detection and multilingual support

**Configuration:**
```bash
OPENAI_API_KEY=sk-...
OPENAI_MODEL=gpt-4o-transcribe
OPENAI_TRANSCRIPTION_PROMPT="Your custom prompt here"

# Make OpenAI the default provider
PROVIDERS_PRIORITY=openai,deepgram,gemini
```

**Models:**
- `gpt-4o-mini-transcribe` - Faster, lower cost
- `gpt-4o-transcribe` - Higher quality

### Google Gemini
Uses Google's dedicated speech-to-text model `gemini-transcribe-live-1` over the Gemini Live API
(BidiGenerateContent WebSocket). The model only transcribes. It takes no prompt.

**Configuration:**
```bash
GEMINI_API_KEY=your-key-here               # an AI Studio (Gemini API) key
GEMINI_MODEL=gemini-transcribe-live-1      # default
GEMINI_LANGUAGE_CODES=en-US,bg-BG          # optional BCP-47 hints; empty = automatic detection
GEMINI_CUSTOM_VOCABULARY=Jitsi,jicofo      # optional terms to bias the recognition to
GEMINI_ROTATE_AFTER_MS=480000              # replace the connection after 8 minutes (60000..500000, or 0; see below)

PROVIDERS_PRIORITY=gemini,openai,deepgram
```

A per-connection `lang` replaces `GEMINI_LANGUAGE_CODES`. Without hints the model detects the
language and follows code-switching. Google lists 85+ languages; most of them, Bulgarian included,
are marked "Experimental".

**Protocol (measured against the API on 2026-12-10):**
- Setup: `setup.model`, `setup.generationConfig.responseModalities: ["TEXT"]` and
  `setup.inputAudioTranscription` (`languageCodes`, `customVocabulary`). Audio waits for `setupComplete`.
- Audio: `realtimeInput.audio` with `mimeType: "audio/pcm;rate=16000"` (16 kHz mono PCM).
- Interim: `serverContent.interimInputTranscription.text`, the text of the current utterance so far.
- Final: `serverContent.inputTranscription.text` and `.languageCode` (for example `en`, `bg`). No timestamps.
- Server VAD: `voiceActivity.type` is `ACTIVITY_START` or `ACTIVITY_END`.
- `realtimeInput.audioStreamEnd` finalizes the pending utterance within about 0.3 s and the session
  stays open. Speech that continues right after it can be lost until the VAD starts again, so the
  backend sends it only from `forceCommit()` (idle audio) and on a replaced connection.

**Connection limit:** the API closes a connection after 10 minutes. The backend replaces it before
that, make before break:

1. After `GEMINI_ROTATE_AFTER_MS`, the backend starts the replacement at once if nobody speaks.
   Otherwise it waits for the next `ACTIVITY_END`. 60 s after `GEMINI_ROTATE_AFTER_MS`, or at a
   `goAway`, it starts the replacement in any case. `GEMINI_ROTATE_AFTER_MS=0` disables only the timed
   replacement. Other values are moved into 60000..500000 with a warning: a shorter period replaces
   the connection all the time, and with a longer one the 60 s deadline comes too close to the
   10-minute close.
2. It opens a new connection and moves the audio to it after its `setupComplete`.
3. It sends `audioStreamEnd` on the old connection. The old connection can still deliver the finals
   of the utterances that started on it, and its interims are not forwarded. The backend counts
   these utterances (at most two: speech can start again while the new connection does its setup).
   It closes the old connection after the last of their finals, or after 5 s.
4. If the new connection fails, or does not confirm its setup within 10 s, the old connection stays
   in use. The backend tries again after 5 s, at the next pause in speech until the 60 s deadline.
   A pause during the 5 s does not start an attempt.
5. If the old connection closes before the new one is ready, the backend reports `onClosed`, and the
   new connection is closed too.

**Utterances with no final:** when an utterance has interims and gets no final, the backend sends its
last interim as the final, with the same `message_id`. This occurs when the final is empty, when the
server closes the connection, and when a replaced connection reaches its 5 s limit.

Metrics: `gemini_connection_rotated` counts the replacements. `gemini_api_error` counts the failures,
by `errorType`:
- `connection_failed`: the WebSocket could not be created.
- `websocket_error`: an error event on a connection.
- `setup_timeout`, `setup_closed`: a new connection did not confirm its setup.
- `api_error`: an error frame from the API.
- `closed`: the server closed the connection in use.
- `rotation_failed`: a replacement failed. The cause is counted too, so one failed replacement
  counts two times (for example `websocket_error` and `rotation_failed`).
- `final_missing`: an utterance got its last interim as the final (see above).
- `handler_exception`: a transcription callback threw an exception.

A failed connection gives no HTTP status (the global `WebSocket` does not show the upgrade
response), so the log cannot tell a bad key from a network failure. The close code is logged.

**Message ids:** the interims and the final of one utterance have the same `message_id`.

### Deepgram
Uses Deepgram's WebSocket streaming API for real-time transcription.

**Features:**
- WebSocket-based streaming
- Interim and final transcriptions
- Very low latency (~300ms)
- Confidence scores
- Diarization (speaker identification)
- Punctuation
- Language detection and multilingual support
- One WebSocket connection per participant

**Configuration:**
```bash
DEEPGRAM_API_KEY=your-key-here
DEEPGRAM_MODEL=nova-2
DEEPGRAM_ENCODING=opus            # Audio encoding: opus (default, passes raw Opus/Ogg) or linear16 (decoded PCM)
DEEPGRAM_LANGUAGE=multi           # Multilingual code-switching (default)
DEEPGRAM_INCLUDE_LANGUAGE=true    # Append language to transcript (e.g., "Hello [en]")
DEEPGRAM_PUNCTUATE=true
DEEPGRAM_DIARIZE=false
DEEPGRAM_TAGS=production,region-us  # Comma-separated tags for all sessions (max 128 chars each)

# Make Deepgram the default provider
PROVIDERS_PRIORITY=deepgram,openai,gemini
```

**Models:**
- `nova-2` - Latest and most accurate (recommended)
- `nova` - Previous generation
- `enhanced` - Enhanced general model
- `base` - Fastest, lower cost

**Technical Details:**
- Uses WebSocket API: `wss://api.deepgram.com/v1/listen`
- Audio encoding options (via `DEEPGRAM_ENCODING` env var):
  - **opus** (default): Passes the client's raw audio directly to Deepgram without decoding. When the client sends raw Opus frames (`?encoding=opus`) Deepgram receives raw Opus at 48kHz; when the client sends Ogg-Opus (`?encoding=ogg-opus`) Deepgram receives the Ogg container and auto-detects the encoding from the header. More efficient (skips decoding), lower CPU usage.
  - **linear16**: Decodes audio to PCM at 24kHz, 16-bit, mono before sending to Deepgram. Higher CPU usage but universally compatible.
- Returns both interim and final transcriptions
- Supports KeepAlive, Finalize, and CloseStream control messages
- Authentication via Sec-WebSocket-Protocol header
- Multilingual streaming support:
  - Defaults to `language=multi` for automatic multilingual code-switching (31+ languages with Nova-3)
  - Can specify single language (e.g., `en`, `es`, `fr`, `de`, `pt`, etc.)
  - Automatically adds `endpointing=100` for multilingual mode (recommended for code-switching)
  - The detected language is always set as the `language` property on the transcription event when provided by Deepgram (applies to both standard and diarized paths), regardless of `DEEPGRAM_INCLUDE_LANGUAGE`
  - Optional: Also append language as a text suffix (e.g., `"Hello [en]"`) via `DEEPGRAM_INCLUDE_LANGUAGE=true`
  - **Note**: `detect_language` parameter is NOT supported for streaming (only for pre-recorded audio)
- Generates unique UUID for each transcription message
- **Tagging support**:
  - Tags can be set via `DEEPGRAM_TAGS` environment variable (comma-separated, applies to all sessions)
  - Tags can be added per-session via URL parameters: `tag=value` (multiple parameters supported)
  - URL tags are combined with environment tags and sent to Deepgram's API
  - Useful for organizing and filtering transcription requests in Deepgram's dashboard
  - **Validation**: Each tag must be ≤ 128 characters (enforced at connection time)
  - Invalid tags will cause the WebSocket connection to be rejected with a descriptive error
  - Example: `ws://host/transcribe?sessionId=test&tag=production&tag=region-us&tag=customer-service`

### xAI
Uses xAI's WebSocket STT streaming API for real-time transcription.

**Features:**
- WebSocket-based streaming
- Interim and final transcriptions
- Smart turn detection (configurable confidence threshold + timeout)
- Confidence scores (word-level, averaged per segment)
- Diarization (speaker identification)
- Language auto-detection (reported on final transcription)
- One WebSocket connection per participant

**Configuration:**
```bash
XAI_API_KEY=your-key-here
XAI_LANGUAGE=                     # Language code (e.g. en, fr, de); omit for auto-detect
XAI_INCLUDE_LANGUAGE=true         # Append language to transcript (e.g., "Hello [en]")
XAI_DIARIZE=false                 # Enable speaker diarization
XAI_ENDPOINTING=850               # Silence ms before a final (utterance segmentation); always sent; default 850
XAI_SMART_TURN=                   # End-of-turn confidence (0.0–1.0); OPT-IN, unset = disabled (only for multi-speaker single streams; we run one stream per participant)
XAI_SMART_TURN_TIMEOUT=500        # Max silence ms before forced speech_final; only sent when XAI_SMART_TURN is set; default 500
XAI_GRANULAR_FINALS=false         # Roll-own granular finalization: commit a stable prefix incrementally instead of one final per turn (fixes long-turn-vs-acks ordering); default OFF
XAI_GRANULAR_STABILITY_MS=1000    # Debounce: a word freezes after this many ms unchanged; default 1000
XAI_GRANULAR_GUARD_WORDS=3        # Volatile words held back at the growing edge; default 3
XAI_GRANULAR_MIN_WORDS=5          # Frozen words are batched into >= this many-word segments (or at a sentence end); default 5
XAI_MAX_TURN_MS=4000              # Longest a turn may go without a final (default mode); its committed segments are emitted once it is this old; 0 disables
XAI_IDLE_TURN_END_GRACE_MS=3000   # With the cap on: how long after the idle flush to wait for xAI's speech_final before ending the turn without it
XAI_ENCODING=l16                  # l16: decode the client's Opus to 16 kHz PCM (default); opus: pass raw Opus packets through unchanged (Ogg input still decoded)
XAI_IDLE_FLUSH=finalize           # finalize: xAI's {"type":"finalize"} message on idle (default); silence: inject endpointing+300 ms of PCM zeros (l16 only, rollback)
XAI_TURN_SOFT_MAX_WORDS=20        # Cap word budget: release the held segments at this many words once the last one ends a sentence (0 = off)
XAI_TURN_HARD_MAX_WORDS=35        # Cap word ceiling: release at this many words regardless; a longer single segment is cut at its longest pause (0 = off)
XAI_STT_URL=wss://api.x.ai/v1/stt  # Override STT endpoint (optional)
XAI_STT_ENDPOINTS=                 # Named STT endpoints, a JSON object such as {"eu":"wss://eu-west-1.api.x.ai/v1/stt"} (optional). A connection with ?xai_stt_endpoint=<name> uses that entry instead of XAI_STT_URL. The parameter names a configured entry and never carries a URL. A name that is not configured, or a connection whose provider is not xAI, closes the socket with 1002 and never falls back to XAI_STT_URL or to another provider. A resumed session that names a different endpoint than it was created with also closes with 1002. An empty or malformed name gets HTTP 400. Names: 1 to 32 characters of a-z, 0-9 and hyphen, the first a letter or digit. The URL parameter is lower-cased and the names in the map are not, so an entry named EU is dropped. Each URL has no credentials, query or fragment. In wrangler vars, the value can be a string or a JSON object

# Make xAI the default provider
PROVIDERS_PRIORITY=xai,openai,deepgram,gemini
```

**Supported languages:** `en`, `fr`, `de`, `ja`, `zh`, `hi`, `ko`, `ru`, `ar-EG`, `ar-SA`, `ar-AE`, `bn`, `id`, `it`, `pt-BR`, `pt-PT`, `es-MX`, `es-ES`, `tr`, `vi`

**Technical Details:**
- Uses WebSocket API: `wss://api.x.ai/v1/stt`; all config via URL query parameters
- Authentication via `Authorization: Bearer` header (passed using Node.js/CF Workers-specific third constructor argument)
- Receives raw binary frames (not base64) in one of two formats, per `XAI_ENCODING`: `l16` (default) is signed 16-bit LE PCM at 16kHz, xAI's native rate, decoded from the client's Opus; `opus` is the client's raw Opus packets passed through unchanged, one per frame, with `encoding=opus` and no `sample_rate` on the stream URL; the desired format is the constant `{ encoding: 'opus', sampleRate: 48000 }` rather than a copy of the input, so a `start` changing only the client's sample rate or channels does not reconnect the stream (xAI ignores both for Opus). Verified against xAI: the same transcript, speaker labels, word timestamps and `is_final` cadence as PCM, and it saves a decode per participant. Only bare `opus` input is passed through; `ogg` input is still decoded, since xAI wants bare packets. `getDesiredAudioFormat()` records the choice in `negotiatedFormat` for `buildStreamUrl()`, as `DeepgramBackend` does. One caveat of pass-through, shared with Deepgram's: the decoder's packet-loss concealment is bypassed, so a lost packet reaches xAI as a 20 ms splice instead of concealed audio (`PassThroughDecoder` still drops out-of-order packets). Channel count is not a concern: an Opus packet's layout is in the packet and a one-channel decoder, xAI's like ours, downmixes a stereo-encoded packet itself; only multistream (surround) Opus would differ, and it needs the Ogg/multistream framing that is not passed through
- `transcript.partial` events → interim transcriptions; optionally split by speaker when `XAI_DIARIZE=true`
- `transcript.partial` with `is_final=true` → a committed segment of the turn (held, see the long-turn cap below); with `speech_final=true` → the end of the turn, carrying the whole turn's text, normally its only final. Empty `is_final` events during silence are ignored
- `transcript.done` event → fires at stream end and ends a turn in progress like a `speech_final` (an empty one flushes what the long-turn cap holds; a non-empty one emits the rest of the turn); includes detected `language` field
- Detected language is always set as the `language` property on final transcription events; `XAI_INCLUDE_LANGUAGE=true` additionally appends it as text suffix (e.g. `[en]`) — these are independent behaviours (same as Deepgram)
- Diarization splits messages by consecutive speaker segments; each message carries a `speaker: number` field (same as Deepgram)
- `forceCommit()` finalizes the trailing utterance when the stream goes idle **without closing the connection**, by sending xAI's documented `{"type":"finalize"}` client message (`XAI_IDLE_FLUSH=finalize`, default): xAI answers with a `speech_final` in ~0.15 s (measured) and the stream stays open for the next utterance. The pre-`finalize` method, injecting `endpointing` + 300 ms of 16 kHz PCM silence so xAI's VAD crosses its threshold, is kept behind `XAI_IDLE_FLUSH=silence` for rollback; it needs a PCM stream, so the raw-Opus path always uses `finalize`. `audio.done` remains unused: it closes the WS (1006) and forces a cold start of the next utterance. With the long-turn cap on, either flush arms the idle turn end (`XAI_IDLE_TURN_END_GRACE_MS` after the flush, plus the silence length on the silence path).
- **Error events.** `"ASR stream timed out"` → `onError(..., recoverable = true)`, and the owner reopens the stream in place. `"Transcription failed on the current utterance; will retry if the session continues"` → a `warn` log only. The stream stays open, because xAI says the session continues. If xAI closes the socket anyway, that is a plain remote close (`onClosed`). Three such failures in a row with no non-empty transcript between mean a broken stream. The third one takes the recoverable path. Every other error → `onError(..., recoverable = false)`, and the backend closes the stream
- **Segmentation:** finals are driven by `endpointing` (silence ms; always sent, default `850` via `XAI_ENDPOINTING`). `smart_turn` (end-of-turn detection for a multi-speaker single stream) is **opt-in / disabled by default** — we run one stream per participant, so it has no turns to detect and only delays finals across mid-sentence pauses. `endpointing`, `smart_turn`, and `smart_turn_timeout` are also overridable **per-connection** via URL query params (resolved as `backendConfig.xaiX ?? config.xai.X`)
- **Granular finalization (`XAI_GRANULAR_FINALS`, default OFF):** by default xAI emits one final per turn (only on end-of-turn `speech_final`, which re-emits the whole turn), so a long turn lands in the stored transcript after other speakers' short acks. When enabled, `XAIGranularSegmenter` reconstructs xAI's growing hypothesis from the interim stream and commits a **stable prefix** once it's been unchanged for `XAI_GRANULAR_STABILITY_MS` (default 1000), holding back `XAI_GRANULAR_GUARD_WORDS` (default 3) volatile words, batched into `XAI_GRANULAR_MIN_WORDS` (default 5)-word segments emitted as finals — so the long turn interleaves in order (Deepgram-style: the in-progress remainder is emitted as an interim). The end-of-turn `speech_final` is **reconciled** (only the uncommitted trailing remainder is flushed from its authoritative text — the whole-turn re-emit is never reprinted; reconciliation only appends). A non-empty `transcript.done` is deduped via `hasActiveTurn()`. Scoped to the **non-diarized** path; the stream-timeout reconnect is unchanged. Granular commits before the end of a turn are reported as `midUtterance` (the owner keeps its idle force-commit armed), and, with the long-turn cap on, the `forceCommit()` idle flush is skipped when the granular turn already ended after the last audio and no turn has opened since (`hasActiveTurn()`). Flag + stability/guard knobs are per-connection overridable (`xai_granular_finals`/`xai_granular_stability_ms`/`xai_granular_guard_words`); `min_words` is global-only (`XAI_GRANULAR_MIN_WORDS`, a batching detail, not a correctness knob). Defaults tuned live (0 word-edits, first commit ~2.9s vs ~29s before); see `unreal-agents/experiments/xai-vs-deepgram-finalization/TUNING.md`
- **Long-turn cap (`XAI_MAX_TURN_MS`, default 4000; 0 disables):** in the default one-final-per-turn mode (and always when diarized), xAI commits each segment of a turn with `is_final=true` but only the end-of-turn `speech_final` (carrying the whole turn) produces a final, so a speaker who never pauses for `endpointing` ms, the silence a `speech_final` needs, gets no final at all — any continuous speaker, and two people handing over faster than that. `XAIBackend` holds a turn's committed segments; once the turn is older than the cap they are emitted as a final (by a per-turn timer, or by the commit that finds the turn past the cap), and each further segment is emitted as it commits. A turn that ends inside the cap is emitted exactly as before. Global-only (no URL param).
  - **Early finals are `midUtterance`**, so the owner's idle force-commit still finalizes the rest if the speaker stops. Held segments are joined by `joinText`: no space between two pieces of a language written without spaces (zh/ja/th; judged on whole code points, so Han outside the BMP counts). xAI's `is_final`s are each their own segment and are held as they come; one that starts with the previous one's words is a speaker repeating themselves, not an accumulating segment, and is kept. The cap timer logs at info when it fires with nothing held.
  - **Word budget.** The clock alone released whatever had accumulated, which for a fast speaker was far more than a caption (the guides put a block at about two lines, six seconds, 20-40 words). So the held segments are also released when they hold at least `XAI_TURN_SOFT_MAX_WORDS` (20) and the last one ends a sentence (`endsSentence` in `sentenceEnd.ts`, shared with the granular segmenter: Unicode `Sentence_Terminal`, so CJK, Devanagari, Arabic and the rest count; a language without terminators just waits for the ceiling), or `XAI_TURN_HARD_MAX_WORDS` (35) regardless; what is held is released first when the next segment would take it past the ceiling. A single committed segment longer than the ceiling, and the turn end itself (the whole `speech_final`, or the rest of it after early finals), is cut into pieces between the two budgets, each its own final, at the longest inter-word pause of at least 250 ms that also ends a sentence, else the longest such pause, else the last sentence end in range, else — only when the words carry `start`/`end`, so a pause could have been found — the ceiling; with no timestamps and no sentence end in range what is left goes out whole, since a long block beats one cut mid-phrase. Counts are UAX #29 words throughout; cuts fall only between `words` entries, so each piece keeps its own speaker labels, and a piece's text is cut from xAI's own `text` (the same cut the `speech_final` reconciliation makes, so `¿` and a quote that open the next sentence stay with it) when the entries render to the same words, else rebuilt from the entries. Because the budget lets held segments coexist with early-emitted words in one turn, the check that a `speech_final` carries the held words aligns them after the emitted ones. Each release goes through the same `flushHeldSegments`/`recordEmitted` path as a time-cap release, so the `speech_final` reconciliation is unchanged. Both knobs are global; `0` turns that rule off (soft 0 makes half the ceiling the shortest piece a cut may make), and `XAI_MAX_TURN_MS=0` turns the whole cap off including the budget.
  - **The rest of the turn.** The later `speech_final` (or a mid-turn `transcript.done`) emits only the rest, found by `alignTurnRest`: the last emitted words are located in the whole-turn text — in the `words` entries when diarized, otherwise the text's words by UAX #29 word boundaries (`Intl.Segmenter`, so languages written without spaces align too; entries are split by the same boundaries, so a held segment with no speaker labels aligns against a labelled `speech_final`) — because xAI may re-punctuate or re-tokenise it, so it is not always a literal prefix. The anchor is accepted only within `anchorSlack` of where the emitted word count puts it (four words, or half the count, up to eight — a spelled-out number adds several, but a recurring phrase deep in a long turn must not be taken for the tail). If those words cannot be found, a `speech_final` that starts with exactly the turn's first few words is the whole turn and the emitted word count is dropped from it; any other carries only the turn's tail and is emitted whole (a repeat is preferred to a loss). Both fallbacks warn, with counts only; the text goes to a debug line. The text rest is cut from the original string right after the last emitted word: what belongs to the emitted part (anything attached to its last word up to the first opener a letter or digit follows — `20%.`, `"yes".`, `fell—` — then sentence punctuation, closing brackets and a spaced dash) is dropped, and what prefixes the rest (`¿`, a quote, `$100`, a minus sign, `「`) is kept; a rest that starts at the first word is the text in full. What was emitted is kept as a fixed-size record (`EmittedTurn`: a count plus the first and last few words), so a turn with no `speech_final` does not grow memory.
  - **A `speech_final` that does not carry the held segments.** xAI has been seen to reset mid-turn, so a `speech_final` may hold only what followed. When it carries neither the first nor the last words of the held segments, they are flushed first (a warn with counts). A held segment shorter than an anchor is discarded instead, since `OK.` cannot be told from a re-rendered `Okay,` and a repeat is worse than the loss the old behaviour had.
  - **Idle turn end and carried records.** If xAI answers the idle flush (the `finalize` message, or the injected silence) with no `speech_final` within `XAI_IDLE_TURN_END_GRACE_MS` (3s), the turn's held segments are flushed and its clock stopped, so later segments are not all emitted at once as past the cap; the idle turn end is not armed when the flush could not be sent. What was emitted is kept (`carried`) so a late `speech_final`/`transcript.done`, or a turn xAI keeps open after the speaker resumes, is reconciled rather than repeated, while a fresh turn (which lacks the carried words) is emitted whole. A record that is *only* carried words needs its full three-word anchor near where the count puts it (or an exact repeat of a short turn), so a turn of fewer than three words that xAI folds into the next `speech_final` is repeated rather than risked. A carried record keeps the count at each turn end (`carriedAt`, the last few — idle ends, and the end that makes it `lastTurn`), so once a new turn's early finals are recorded on top of it its anchor is accepted at the whole count (xAI folded the ended turns in) or at the words recorded since any of those boundaries (a fresh turn, or the late answer for one idle-ended turn among several), so neither is repeated.
  - **Other turn ends.** A held segment is also flushed, as the end of the utterance, when the stream errors (API error or live-socket error) or xAI closes the socket; an empty `speech_final` or `transcript.done` ends the turn; a non-empty `transcript.done` right after a `speech_final`, with no audio in between, is reconciled against that turn (the same text emits nothing, a tail emits the tail, and a turn never seen in a partial is emitted whole). An owner-driven teardown drops what is held, exactly like the uncommitted interim text. The idle flush is skipped when a turn already ended after the last audio and no turn has opened since. `lastLanguage` is taken from a turn end too, so a speaker whose `language` arrives only on the `speech_final` still gets it on the next turn's early finals.
  - **Diarized turns.** Between 2026-09-19 and 2026-10-04 an `is_final` segment's words often carried no `speaker` (whole first segments, and the trailing words of later ones), and the labels that were present disagreed with the `speech_final`'s on 12-30 % of words; xAI fixed both on 2026-10-04, and since then every `is_final` word is labelled and the labels match the `speech_final`'s (0 of 145 relabelled on the two-voice captures in `test/fixtures/xai-diarized-dialog-*.json`). The tolerant rules stay: an unlabelled word takes the speaker of the word before it, so a segment is not cut into two finals at the first unlabelled word, and a committed segment that arrives without `words`, or with none labelled, keeps the speaker the turn was last emitted under.
  - **`XAI_MAX_TURN_MS=0` restores the pre-cap behaviour:** no turn clock, nothing is held, no idle turn end, no silence skip (in granular mode too), and a non-empty `transcript.done` is always emitted; only the `midUtterance` flag on granular commits remains, a granular fix of its own whose rollback is `XAI_GRANULAR_FINALS`.
- No model selection for the STT endpoint (model is inherent to the service), and no region is pinned
- **Handshake failure handling:** a rejected upgrade (xAI answers the WS handshake with an HTTP response when its STT backend is unavailable — fleet-wide `503`s observed 2026-09-10) is caught via `ws`' `unexpected-response` event, which logs the `status`, `requestId` (`x-request-id`/`x-requestid`/`request-id`/`x-amzn-requestid`/`cf-ray`), `retryAfter`, the full response headers, the response body (bounded by a 1s read timeout so a hung read can't stall the retry) and the request URL. The request id of a *successful* handshake is also captured (`upgrade` event) and appended to every later failure log for that stream, so a mid-stream error can be traced in xAI's logs too. `connect()` then retries up to `XAI_CONNECT_ATTEMPTS` (4) times for **every** rejection except an auth failure (`XAI_FATAL_UPGRADE_STATUSES` = 401/403) and for pre-open transport errors; a malformed `XAI_STT_URL` still fails fast at construction. The retryable set is a denylist rather than an allowlist because the allowlist was twice too narrow — it needed the Cloudflare origin-failure codes 521-526/530 added (`api.x.ai` is behind Cloudflare, whose edge returns these when xAI's origin is down/timing out/failing TLS), and then on 2026-09-22 xAI answered **404** to every upgrade for 7 minutes fleet-wide while 404 was on the fail-fast list as a presumed misconfiguration. An xAI rejection carries no body and nothing that separates "your request is wrong" from "our backend is missing", so the status cannot decide it. The delay is `XAI_CONNECT_BACKOFF_MS` (250ms base, doubling, ±25% jitter, capped 4s), or the rejection's `Retry-After` when it sent one (delay-seconds or HTTP-date), capped at the same 4s — a participant's audio buffers behind `connect()`, so we never hold it longer however long xAI asks (not retrying at all would not honour the header either: the next media frame would open a fresh connection immediately). When the attempts are exhausted on a transient failure, the delay we would have waited is left as a **process-wide cooldown** that the next `connect()` in the process (the fresh backend the next media frame creates, or a recovery reconnect) waits out first, so an outage doesn't degrade into a per-participant hammer loop. Each attempt carries a 5s `handshakeTimeout` (`ws` has none by default) so a silent endpoint can't hang `connect()`, and `close()` interrupts any wait rather than letting it run out — a `close()` mid-handshake is logged at info as an abandonment, not as a provider failure. Attempts that will be retried log at `warn` (full headers/body only on the first and final attempt, to bound log volume during an outage); each failed attempt increments `otp_backend_handshake_failures_total{provider="xai", reason}`. Only after the last attempt does it report `onError('websocket_error', …)` (errorType unchanged; the status + request id are carried in the message) and close — previously the first rejection was fatal, so the participant was dropped and the next media event immediately reconnected with no backoff

### Mistral
Uses Mistral's Voxtral realtime WebSocket API for transcription.

**Features:**
- WebSocket-based streaming
- Interim and final transcriptions
- Multilingual with language switching inside one stream (auto-detect, or a fixed `language`)
- One WebSocket connection per participant

**Configuration:**
```bash
MISTRAL_API_KEY=your-key-here
MISTRAL_MODEL=voxtral-mini-transcribe-realtime-3

# Make Mistral the default provider
PROVIDERS_PRIORITY=mistral,openai,deepgram,gemini
```

**Technical Details:**
- Uses WebSocket API: `wss://api.mistral.ai/v1/audio/transcriptions/realtime?model=<model>`
- Authentication via `Authorization: Bearer` header (the `ws` package, as for xAI)
- `session.update` is sent on open with `pcm_s16le` at 16 kHz and, when the connection has one, `language`. Mistral rejects session changes after audio has started, so `updatePrompt()` only logs a warning
- Audio is sent as base64 `input_audio.append` messages of 16 kHz PCM decoded from the client's Opus
- Mistral streams `transcription.text.delta` events and has no per-utterance final event. Its turn detection is not enabled: measured turns were about 20 s long, too long for captions. Instead the backend collects the deltas, emits the text so far as an interim, and emits a final at each sentence end (`endsSentence`, shared with xAI). These finals are `midUtterance`, so the owner's idle force-commit stays armed
- `forceCommit()` sends `input_audio.flush`. Mistral finishes the pending text and answers with `transcription.done`; the text not yet emitted becomes a final. The session stays open, and an idle session after a flush is not timed out (measured 60 s) and is not billed
- Without a flush, Mistral ends a session about 30 s after the last audio with error code `3804` ("Timeout waiting for response from streaming transcription.") and close code 1013. That error is reported as recoverable, so the owner reopens the stream in place; every other error event is fatal
- Mistral does not report the detected language, so finals carry no `language` field

### Gladia
Uses Gladia's live API (`/v2/live`) for transcription.

**Features:**
- WebSocket-based streaming
- Interim and final transcriptions
- Language auto-detection, a fixed `language`, or code-switching between several
- One session per participant

**Configuration:**
```bash
GLADIA_API_KEY=your-key-here
GLADIA_MODEL=solaria-3
GLADIA_API_URL=https://eu.api.gladia.io
GLADIA_LANGUAGES=                 # e.g. en,fr; empty = detect
GLADIA_ENDPOINTING=0.3            # Seconds of silence that end an utterance (0.01 to 10)

# Make Gladia the default provider
PROVIDERS_PRIORITY=gladia,openai,deepgram,gemini
```

**Technical Details:**
- Two steps: `POST /v2/live` with the `x-gladia-key` header and the session settings returns a WebSocket URL, and the audio goes to that URL. The URL carries a token, so it is never logged; the session id is
- Audio is sent as binary frames of 16 kHz PCM decoded from the client's Opus
- The interims and the final of one utterance share a `message_id`. The final carries `language`
- Gladia ends an utterance after `endpointing` seconds of silence in the audio. `0.3` is sent instead of Gladia's own default, which cut sentences at every short pause
- Gladia has no message that ends an utterance. `forceCommit()` sends `endpointing` + 0.3 s of silence; the final came about 0.2 s later (measured 2026-12-29). The session stays open
- Gladia closes a session with code 1000 after about 60 s without audio (measured). It is a normal close, not an error: the participant's next audio opens a new session
- The backend closes the socket with code 1000. With any other code the session keeps running at Gladia for a while (still `processing` after 20 s, measured) and counts against the concurrency limit of the account
- Each participant who talks uses one live session of the account. When none is free, Gladia answers the POST with HTTP 429, and the participant is retried with the usual backoff
- `updatePrompt()` is a no-op: Gladia takes no prompt

## Architecture

### Backend Interface
All backends implement the `TranscriptionBackend` interface:

```typescript
interface AudioFormat {
  encoding: 'l16' | 'opus' | 'ogg';
  channels?: number;
  sampleRate?: number;
}

interface BackendConfig {
  language?: string;
  prompt?: string;
  model?: string;
  tags?: string[];
}

interface TranscriptionBackend {
  // Lifecycle
  connect(config: BackendConfig): Promise<void>;
  close(): void;
  getStatus(): 'pending' | 'connected' | 'failed' | 'closed';

  // Audio
  sendAudio(audioBase64: string): Promise<void>;
  forceCommit(): void;

  // Format negotiation — called on every reinitializeDecoder (initial setup, on updateInputFormat,
  //   and again on any new backend instance created by reconnectBackend)
  getDesiredAudioFormat(inputFormat: AudioFormat): AudioFormat;

  // Configuration
  updatePrompt(prompt: string): void;

  // Callbacks
  onInterimTranscription?: (message: TranscriptionMessage) => void;
  // midUtterance: the final commits only part of an utterance still in progress (see below)
  onCompleteTranscription?: (message: TranscriptionMessage, midUtterance?: boolean) => void;
  onError?: (errorType: string, errorMessage: string, recoverable?: boolean) => void;
  onClosed?: () => void;
}
```

`OutgoingConnection` clears its idle force-commit timer on every final, because a final normally
means the provider has finalized the pending audio. A backend that emits a final **before** the
utterance ends — xAI's long-turn cap and granular finals — passes `midUtterance = true`, so the
timer stays armed: if the speaker stops right after that final, the force-commit is what gets the
rest of the utterance finalized. Omitting it (every other backend) keeps the old behaviour.

### Audio Format Negotiation

`OutgoingConnection` calls `backend.getDesiredAudioFormat(inputFormat)` on every
`reinitializeDecoder` call — at initial setup and whenever `updateInputFormat()` is called.
The returned `AudioFormat` tells `AudioDecoderFactory` what to produce:

```
Client audio (ogg-opus / raw opus / l16 / …)
        ↓
OutgoingConnection calls getDesiredAudioFormat(inputFormat)
        ↓
  desiredFormat differs from previous?  →  close old backend, open fresh one
        ↓
AudioDecoderFactory.createAudioDecoder(inputFormat, desiredFormat)
        ↓
  outputFormat.encoding === 'opus' or 'ogg'  →  PassThroughDecoder (no decode)
  outputFormat.encoding === 'l16'            →  OpusAudioDecoder   (decode to PCM)
        ↓
sendAudio() called with base64-encoded bytes in the negotiated format
```

**Lost and late packets.** The decoder orders the packets of a participant by `media.chunk`. Jitsi Videobridge
sends `chunk` as a decimal string; the proxy reads a string or a number. What a backend receives then depends on
the decoder:

| Input → backend format | Lost packet (gap in `chunk`) | Late packet (`chunk` not above the last one) |
|---|---|---|
| Opus → `l16` (`OpusAudioDecoder`) | Concealment audio before the next packet, at most 120 ms for each gap | Dropped |
| Opus → `opus` (pass-through) | Nothing: the backend gets the packets on both sides of the gap | Dropped |
| Ogg → `l16` or `ogg` | Nothing | Dropped |
| `l16` → `l16` | Nothing | Dropped |

A backend that gets `l16` from Opus input therefore receives slightly more audio than the packets carry when
packets are lost. A `start` event for the participant starts the numbering again.

If the desired format changes between calls (e.g. input switches from `opus` to `l16` and
Deepgram now wants `linear16` instead of `opus`), `OutgoingConnection` closes the old backend
connection and opens a fresh one before creating the new decoder. This means `getDesiredAudioFormat`
must be a **pure function of `inputFormat`** for a given backend configuration.

If your backend stores the result as a side effect for use in `connect()` (like `DeepgramBackend`
stores `negotiatedFormat` to build the WebSocket URL), that side effect will be re-applied when
`getDesiredAudioFormat` is called on the new backend instance, so the behaviour is correct.

**PCM mode (default):** Return `{ encoding: 'l16', sampleRate: <rate> }` to receive decoded
16-bit mono PCM at that rate. OpenAI uses 24 kHz; Gemini, Mistral, Gladia and xAI (`l16`) use 16 kHz.

**Raw pass-through mode:** Return the input encoding unchanged (mirror `inputFormat.encoding`)
to skip decoding entirely. Useful when the provider natively supports the client's format.
Deepgram uses this for `opus` and `ogg` input, avoiding unnecessary decode/re-encode overhead.

Example implementations:

```typescript
// Always want PCM (OpenAI)
getDesiredAudioFormat(_inputFormat: AudioFormat): AudioFormat {
  return { encoding: 'l16', sampleRate: 24000 };
}

// Pass through raw audio when possible (Deepgram)
getDesiredAudioFormat(inputFormat: AudioFormat): AudioFormat {
  if (inputFormat.encoding === 'opus' || inputFormat.encoding === 'ogg') {
    return { ...inputFormat };  // shallow copy — do not return the input reference directly
  }
  return { encoding: 'l16', sampleRate: 24000 };
}
```

**Encoding values** used internally (note: the client-facing `ogg-opus` value is normalised to
`ogg` by `validateAudioFormat()` before it ever reaches `getDesiredAudioFormat`):

| Value  | Description |
|--------|-------------|
| `l16`  | 16-bit linear PCM, little-endian |
| `opus` | Raw Opus frames (no container) |
| `ogg`  | Ogg-Opus containerized audio |

**URL Parameter:** Clients can specify the audio encoding format via the `encoding` URL parameter:
- `encoding=opus` (default): Raw Opus frames at 48kHz
- `encoding=ogg-opus`: Containerized Ogg-Opus audio (e.g., from Voximplant)

Example: `wss://host/transcribe?transcribe=true&sendBack=true&encoding=ogg-opus`

### Transcription Messages
Backends must produce `TranscriptionMessage` objects:

```typescript
interface TranscriptionMessage {
  transcript: Array<{ text: string; confidence?: number }>;
  is_interim: boolean;  // true for partial results
  message_id: string;
  type: 'transcription-result';
  event: 'transcription-result';
  participant: { id: string; tag?: string };
  timestamp: number;
}
```

## Adding a New Backend

Before writing caption-shaping code for a backend (word budgets, splitting an over-long final at a
pause or a sentence end, sentence-end detection), note that provider-neutral helpers already exist
as pure functions: `endsSentence` in `src/backends/sentenceEnd.ts` (shared by the xAI cap and
the granular segmenter), and `heldSegment`, `splitLongSegment` and `cutTextBeforeWord` in
`src/backends/XAIBackend.ts`, over a transcript and its words with optional `start`/`end`
timestamps and `speaker`. Lift them next to `sentenceEnd.ts` the first time a second backend
needs them; do not reimplement them per backend.

### 1. Create Backend Class

Create `src/backends/YourBackend.ts`:

```typescript
import type { TranscriptionBackend, BackendConfig, AudioFormat } from './TranscriptionBackend';
import type { TranscriptionMessage } from '../transcriberproxy';
import logger from '../logger';
import { config } from '../config';

export class YourBackend implements TranscriptionBackend {
  private status: 'pending' | 'connected' | 'failed' | 'closed' = 'pending';
  private backendConfig?: BackendConfig;
  private participantInfo: any;
  private tag: string;

  onInterimTranscription?: (message: TranscriptionMessage) => void;
  onCompleteTranscription?: (message: TranscriptionMessage) => void;
  onError?: (errorType: string, errorMessage: string, recoverable?: boolean) => void;

  constructor(tag: string, participantInfo: any) {
    this.tag = tag;
    this.participantInfo = participantInfo;
  }

  async connect(backendConfig: BackendConfig): Promise<void> {
    this.backendConfig = backendConfig;

    // Initialize your connection here
    // - Connect to your transcription service
    // - Set up message handlers
    // - Update this.status to 'connected'

    this.status = 'connected';
    logger.info(`Your backend connected for tag: ${this.tag}`);
  }

  getDesiredAudioFormat(inputFormat: AudioFormat): AudioFormat {
    // Return the format you want to receive.
    // For PCM (most backends):
    return { encoding: 'l16', sampleRate: 24000 };
    // For raw pass-through (if your provider supports Opus/Ogg natively):
    // if (inputFormat.encoding === 'opus' || inputFormat.encoding === 'ogg') {
    //   return { ...inputFormat };  // shallow copy — never return the reference directly
    // }
    // return { encoding: 'l16', sampleRate: 24000 };
  }

  async sendAudio(audioBase64: string): Promise<void> {
    if (this.status !== 'connected') {
      throw new Error('Backend not connected');
    }

    // Send audio to your transcription service.
    // Format matches what getDesiredAudioFormat() returned:
    //   l16  → 24kHz, 16-bit, mono PCM (base64-encoded)
    //   opus → raw Opus frames (base64-encoded)
    //   ogg  → Ogg-Opus container (base64-encoded)
  }

  forceCommit(): void {
    // Force transcription of pending audio
    // Called when audio stream goes idle
  }

  updatePrompt(prompt: string): void {
    // Update transcription prompt with new context
    // Used for transcript history injection
    this.backendConfig!.prompt = prompt;
  }

  close(): void {
    // Clean up connections
    this.status = 'closed';
  }

  getStatus(): 'pending' | 'connected' | 'failed' | 'closed' {
    return this.status;
  }

  private createTranscriptionMessage(
    transcript: string,
    confidence: number | undefined,
    timestamp: number,
    message_id: string,
    isInterim: boolean,
  ): TranscriptionMessage {
    return {
      transcript: [{ text: transcript, ...(confidence !== undefined && { confidence }) }],
      is_interim: isInterim,
      message_id,
      type: 'transcription-result',
      event: 'transcription-result',
      participant: this.participantInfo,
      timestamp,
    };
  }
}
```

### 2. Add Configuration

Update `src/config.ts`:

```typescript
export const config = {
  // ... existing config ...

  yourbackend: {
    apiKey: process.env.YOURBACKEND_API_KEY || '',
    model: process.env.YOURBACKEND_MODEL || 'default-model',
    transcriptionPrompt: process.env.YOURBACKEND_TRANSCRIPTION_PROMPT || undefined,
  },
} as const;

// Add to isProviderAvailable function
export function isProviderAvailable(provider: Provider): boolean {
  switch (provider) {
    // ... existing cases ...
    case 'yourbackend':
      return !!config.yourbackend.apiKey;
    default:
      return false;
  }
}
```

### 3. Register in Factory

Update `src/backends/BackendFactory.ts`:

```typescript
import { YourBackend } from './YourBackend';

export function createBackend(tag: string, participantInfo: any, provider?: Provider): TranscriptionBackend {
  const backendType = provider || getDefaultProvider();

  switch (backendType) {
    case 'openai':
      return new OpenAIBackend(tag, participantInfo);
    case 'gemini':
      return new GeminiBackend(tag, participantInfo);
    case 'yourbackend':
      return new YourBackend(tag, participantInfo);
    default:
      throw new Error(`Unknown transcription backend: ${backendType}`);
  }
}

export function getBackendConfig(provider?: Provider): BackendConfig {
  const backendType = provider || getDefaultProvider();

  switch (backendType) {
    // ... existing cases ...
    case 'yourbackend':
      return {
        language: undefined, // Will be set per-connection based on options
        prompt: config.yourbackend.transcriptionPrompt,
        model: config.yourbackend.model,
      };
    default:
      throw new Error(`Unknown transcription backend: ${backendType}`);
  }
}
```

### 4. Update Documentation

Add your backend to `.env.example` with configuration options and usage notes.

## Backend Comparison

### Latency

| Backend | Typical Latency | Notes |
|---------|----------------|-------|
| OpenAI  | 200-500ms | WebSocket streaming, very low latency |
| Deepgram | ~300ms | WebSocket streaming, very low latency |
| Gemini  | ~0.3-0.8s after end of speech | `gemini-transcribe-live-1`, interims during speech |

### Quality

Quality varies based on:
- Audio quality and noise
- Speaker accent and language
- Model selection
- Prompt engineering

Run experiments using the `transcription-experiments` repo to compare quality for your use case.

### Cost

Costs vary significantly. Check current pricing:
- **OpenAI:** Based on audio duration (~$0.006/minute for Realtime API)
- **Deepgram:** Based on audio duration (~$0.0043/minute for Nova-2)
- **Gemini:** see Google's pricing for `gemini-transcribe-live-1`

### Language Support

All backends support multiple languages with auto-detection:
- **OpenAI:** 50+ languages
- **Deepgram:** 35+ languages
- **Gemini:** 85+ languages, with code-switching (most marked "Experimental" by Google)

## Testing

Test your backend implementation:

```bash
# Configure API key
YOURBACKEND_API_KEY=...

# Make it the default provider
PROVIDERS_PRIORITY=yourbackend,openai,deepgram,gemini

# Run the server
npm start

# Test with real audio or replay a dump
cd ../transcription-experiments

# Use default provider
node scripts/replay-dump.cjs standup-2026-01-14/recording/media.jsonl "ws://localhost:8080/transcribe?transcribe=true&sendBack=true"

# Or specify provider explicitly
node scripts/replay-dump.cjs standup-2026-01-14/recording/media.jsonl "ws://localhost:8080/transcribe?transcribe=true&sendBack=true&provider=yourbackend"
```

## Best Practices

1. **Error Handling**
   - Call `onError` for connection failures
   - Handle API rate limits gracefully
   - For transient, stream-level errors that leave the participant active (e.g. xAI
     closing the ASR stream with `"ASR stream timed out"` after silence), call
     `onError(type, message, /* recoverable */ true)`. `OutgoingConnection` then
     reopens the backend in place (preserving the decoder, transcript history and
     negotiated format) instead of dropping the participant. Omit the third arg (or
     pass `false`) for fatal errors that should tear the connection down.
   - Do not call `onError` for an error after which the provider keeps the stream
     usable. An example is the xAI message "Transcription failed on the current
     utterance; will retry if the session continues". Log it and keep the stream.
     If such errors repeat with no transcript between, report a recoverable error.

2. **Logging**
   - Use the logger from `src/logger.ts`
   - Log connection events (debug level)
   - Log errors (error level)

3. **Metrics**
   - Use `writeMetric` for tracking backend performance
   - Add backend-specific error types

4. **Cleanup**
   - Close connections properly in `close()`
   - Clear timers and intervals
   - Free resources

5. **Testing**
   - Test with real audio
   - Test error scenarios
   - Compare quality with other backends

## Troubleshooting

### Connection Failures

Check logs for specific error messages. Common issues:
- Invalid API key
- Network connectivity
- API quota exceeded
- Unsupported audio format

### High Latency

- **OpenAI:** Check network latency to OpenAI servers
- **Gemini:** The final comes about 0.3-0.8 s after the end of speech. Look at the network latency to `generativelanguage.googleapis.com`

### Poor Quality

- Adjust transcription prompts
- Try different models
- Check audio quality (use `mix-audio.mjs` to listen to recorded audio)
- Run scoring experiments

## Future Backends

Potential backends to add:
- **Azure Speech Services** - Microsoft's speech-to-text API
- **AWS Transcribe** - Amazon's real-time transcription
- **AssemblyAI** - Specialized transcription API
- **Whisper** - Local/self-hosted OpenAI Whisper

Contributions welcome!
