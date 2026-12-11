# Translation Backends

The `/translate` endpoint translates speech to speech: a participant's Opus audio goes in, translated audio in the target language comes back, with the target-language transcript alongside. opus-transcriber-proxy can run it on either of two providers, chosen per deployment or per connection. This document is the `/translate` counterpart of [BACKENDS.md](BACKENDS.md), which covers the transcription backends behind `/transcribe`.

Text translation of transcripts (the `translation-result` messages on `/transcribe`, `ENABLE_TEXT_TRANSLATION`) is a different feature with its own providers; see [docs/claude/text-translation.md](docs/claude/text-translation.md).

## Available Backends

Both providers serve the same realtime protocol: the client sends `session.update`, `session.input_audio_buffer.append` (base64 PCM16 mono 24 kHz) and `session.close`; the server streams `session.output_audio.delta` (base64 PCM16 24 kHz) and `session.output_transcript.delta`. One `TranslatorConnection` code path serves both, and the differences are captured in a `TranslationProviderSpec` (`src/translate/provider.ts`).

### OpenAI (Default)
Uses OpenAI's `gpt-realtime-translate` model over `wss://api.openai.com/v1/realtime/translations`.

**Features:**
- Continuous output audio, delivered in chunks of about 400 ms at about real time
- Sentence-level transcript fragments; no transcript-done event, so the final is assembled by the proxy
- Fixed list of 13 target languages
- Purpose-built model: the session accepts only the target language, no instructions, voice or modality settings

**Configuration:**
```bash
OPENAI_API_KEY=your-key-here
OPENAI_TRANSLATION_API_KEY=       # Separate key for translation (optional; falls back to OPENAI_API_KEY)
OPENAI_TRANSLATION_MODEL=gpt-realtime-translate

# OpenAI is the default; this makes it explicit
TRANSLATION_PROVIDER=openai
```

**Supported target languages:** `en`, `es`, `pt`, `fr`, `ja`, `ru`, `zh`, `de`, `ko`, `hi`, `id`, `vi`, `it`. English names are accepted too (`spanish`). Anything else is rejected at connect, so the direction is never opened.

**Technical Details:**
- The model is a URL query parameter; the account needs tier 1+ access
- Node authenticates with the `realtime` and `openai-insecure-api-key.<key>` subprotocols; the Worker with an `Authorization: Bearer` header (never both, which OpenAI rejects)
- `session.update` is sent on socket open and audio flows at once (`handshake: 'open'`)
- The transcript final is the run's fragments concatenated, emitted at the talk-stop silence boundary and on close (`finalizePendingTranscript`)
- No idle close by default: billing is by audio duration, so a muted participant's open session costs nothing
- Output audio arrives in chunks of about 400 ms at about real time: never more than about 0.5 s ahead, and many chunks 10-130 ms behind (measured). The default pacer lead for OpenAI is therefore 1 s, which forwards the chunks as they arrive: the listener's jitter buffer adapts to the chunk pattern and hides that lateness, where pacing the chunks out at a 200 ms lead exposes it as breaks in the voice. Several times a minute a chunk of continuing speech comes 100-200 ms after the audio before it has played out; it keeps a contiguous RTP timestamp, so the listener's jitter buffer plays it late, where a timestamp gap would be a hole in a word. The direction logs the count and total of these at close ("late chunk(s) of continuing speech")

### xAI
Uses xAI's realtime translation (`grok-realtime-translation-fast`) over `wss://api.x.ai/v1/realtime/translations`.

**Features:**
- Any BCP-47 language tag as the target (no allowlist; Dutch, Cebuano and region tags such as `pt-BR` work)
- Per-segment transcript finals from the server (`session.output_transcript.updated`)
- Output audio in one burst per source phrase, nothing during silence
- Optional TTS voice, or a list of voices spread over a conference's speakers (one per speaker)
- Faster connect than OpenAI (0.3 s against 0.5-1.5 s, measured)

**Configuration:**
```bash
XAI_API_KEY=your-key-here
XAI_TRANSLATION_API_KEY=          # Separate key for translation (optional; falls back to XAI_API_KEY)
XAI_TRANSLATION_URL=wss://api.x.ai/v1/realtime/translations   # Override the endpoint (optional)
XAI_TRANSLATION_VOICE=            # TTS voice (optional; unset = xAI's default, Ara)
XAI_TRANSLATION_VOICES=           # Voices to spread speakers over, comma separated (optional; set, XAI_TRANSLATION_VOICE applies only once xAI has refused every voice of the list)
TRANSLATION_IDLE_CLOSE_MS=120000  # Close a direction with no media for this long (default for xAI; 0 disables)

# Make xAI the default provider
TRANSLATION_PROVIDER=xai
```

The team behind the key needs xAI's realtime-translation entitlement. Without it every upgrade is answered `403 {"error":"Realtime translation is not enabled for this team."}`, however valid the key is otherwise.

**Supported target languages:** any tag with the BCP-47 shape (`es`, `zh-CN`, `zh-Hant`, `ceb`). The primary subtag is lowercased, the rest is sent as given. English names are accepted too. Accepting a tag is not the same as speaking it well: xAI's TTS documents 20 language codes (about 16 distinct languages, since Arabic, Portuguese and Spanish appear as regional variants) and says it can produce others "with varying degrees of accuracy" (https://docs.x.ai/developers/model-capabilities/audio/text-to-speech).

- The one unlisted language tried so far (2026-11-05, `grok-realtime-translation-fast`), Bulgarian on a stage deployment with a couple of voices, was translated mostly correctly but spoken with a strong Russian accent, plausibly the TTS falling back to a trained language with the same script. Other unlisted languages and other voices have not been tried.
- Nothing in the proxy changes how a voice pronounces a language, and OpenAI's endpoint does not offer such languages at all, so expect to test each unlisted language before offering it, and raise what you find with xAI.

**Technical Details:**
- The server speaks first with `session.created`; the proxy answers `session.update` and holds audio in the pending-PCM buffer until `session.updated` (`handshake: 'session'`). A handshake that does not complete within 10 s fails the direction
- Node authenticates with the `xai-insecure-api-key.<key>` subprotocol, the Worker with an `Authorization: Bearer` header. Under header auth xAI echoes no subprotocol, and a client that requested one fails the handshake, so none is requested. Under subprotocol auth xAI echoes the key subprotocol back: never log the negotiated protocol
- `session.update` carries `audio.input.transcription: false` (the bridge gets the source transcript from `/transcribe`), PCM 24 kHz in both directions, and the voice when configured
- **Voices.** xAI synthesises in one TTS voice per session; it does not follow the speaker's voice. All 28 of xAI's built-in voices were accepted by the translations endpoint when probed (2026-11-05): `ara` (the default), `eve`, `leo`, `rex`, `sal`, `carina`, `zagan`, `helix`, `orion`, `luna`, `iris`, `altair`, `zenith`, `perseus`, `helios`, `lux`, `kepler`, `rigel`, `cosmo`, `celeste`, `ursa`, `sirius`, `lumen`, `castor`, `naksh`, `atlas`, `aurora`, `liora`; xAI documents them for its TTS and voice-agent APIs and says every voice speaks every supported language. An unknown voice is answered with an `error` event (`invalid_value`, "Voice 'x' not found") after `session.update`, which fails the direction; the proxy learns the refused voice from that answer (`markVoiceRefused`, once per process, logged at error) rather than checking the list against a fixed set, since xAI adds voices. `XAI_TRANSLATION_VOICES` gives speakers different voices (`voiceForSource`, `src/translate/voices.ts`): a source speaks in the list entry its id hashes to (FNV-1a), the same on every direction and connection opened for that source id, across language changes, translation turned off and on, the idle close, provider drops and bridge reconnects, and in both runtimes, with no shared state. A participant who leaves and rejoins has a new source id and may get a new voice. The bridge spreads a conference's directions over connections as jicofo's `translation.mode` says (one connection per exported source by default, a source's languages split across connects past a cap, or one connection for everything), and a Worker's connections land in different isolates, so nothing stateful could rely on seeing a whole conference. The cost is collisions: two sources may hash to one voice while others go unused, with odds set by the length of the list (three speakers over 8 voices collide about one time in three, over 28 about one in ten), so configure every acceptable voice. The sources that hash to a refused voice take the next entry of the list from their reopen on, every other source keeps its voice; with the whole list refused the single `XAI_TRANSLATION_VOICE` applies, and with that refused too no voice is sent and xAI's default speaks. The refused set is per process (per isolate in the Worker) and lasts until that process restarts: each one learns a bad id from its own first answer, which fails every direction already opened with that voice (every language of every source that hashed to it), so until then a source can briefly speak in different voices on different connections, and after the variable is corrected the old id stays refused until restart, which costs nothing since it is no longer in the list. A voice change for a source is logged ("now speaks in voice"), and the fall-through to the configured or default voice at warn. Both runtimes warn once about a list entry that looks like two ids joined by the wrong separator, a repeated id, or a list that names nothing, and the container logs the effective list at start. The Worker forwards the variable to the container and it is KV-overridable
- `session.output_transcript.updated` carries a segment's whole translation, equal to the concatenated deltas (measured). It is emitted as the final at once and the delta buffer reset; the silence-timer finalization publishes nothing on xAI, since it would print each segment twice. It lands about 1.5 s after the source phrase ends and 0.3-6 s before the segment's audio, because TTS queues behind a continuous speaker, so the subtitle leads the translated speech
- Segments are short phrases endpointed at about 400 ms of silence (17-21 per 46 s of speech, measured), so captions are choppier than OpenAI's sentence-level ones
- Output audio arrives as one burst per segment at 7-900x real time (5.3 s of audio in 0.42 s, measured on a live meeting); the `RtpTimestamper` lays it onto the same monotonic timeline as OpenAI's output, and the `MediaPacer` releases it to the bridge at real time, since a burst longer than a client's jitter buffer (about 4 s) would otherwise be flushed by the client and only partly heard
- The documented `segment.usage` event was never seen in testing; usage is billed from the audio the proxy appended, as for OpenAI
- The server does not answer the client's Close frame; the socket ends with 1006 about a second later, logged at debug once closed
- xAI drops a session after about 5 min without client audio and caps one at about 2 h, with no resume. Both are plain remote closes; the proxy reopens the direction on the source's next media frame
- **Idle close.** xAI bills the greater of audio duration and wall-clock session time, idle included. A direction with no media for `TRANSLATION_IDLE_CLOSE_MS` (120 s) is closed proactively, except while translated audio is still playing out, and reopened on the next frame. Without it a muted participant pays for silence and then loses the direction at xAI's own timing. The cost is on the reopen: the first frames after the silence wait for the connect (0.3 s measured) and the `session.created` / `session.update` / `session.updated` round trips before the buffered PCM flushes, so the first half second or so of speech after a long pause arrives late, buffered rather than lost

## Architecture

### Provider Selection

`TRANSLATION_PROVIDER` picks the deployment default (`openai` when unset). A connection can name its own with the `provider` URL parameter:

```
wss://host/translate?sessionId=...&provider=xai
```

Unlike `/transcribe`, there is no priority list and no fallback: every direction of a connection uses one provider, and a provider the deployment has no key for would fail every direction at connect, so the upgrade is refused early. An unknown provider is the client's error (close 1008 on the container, HTTP 400 on the Worker); a known one with no key is the deployment's (1011 / 503), which the bridge may retry.

In the Cloudflare deployment an operator can move new `/translate` sessions to the other provider without a release through the KV override (`translate:provider-override`); see "Provider overrides" in [docs/claude/cloudflare.md](docs/claude/cloudflare.md).

The same KV namespace can also override the `/translate` settings (`OPENAI_TRANSLATION_MODEL`, `XAI_TRANSLATION_URL`, `XAI_TRANSLATION_VOICE`, `XAI_TRANSLATION_VOICES`, `TRANSLATION_IDLE_CLOSE_MS`, `TRANSLATION_TALK_SILENCE_TIMEOUT_MS`, `TRANSLATE_TRANSCRIPTS`, `TRANSLATION_USAGE_REPORT_INTERVAL_MS`), under `config:<NAME>`. The Worker serves `/translate` itself, so a change applies to the next connection. See "Config overrides" in [docs/claude/cloudflare.md](docs/claude/cloudflare.md). Both kinds of override need the `CONFIG_KV` binding in the wrangler config of the Worker.

### Provider Spec

`TranslationProviderSpec` (`src/translate/provider.ts`) is what a provider contributes:

| Field | OpenAI | xAI |
|---|---|---|
| `url` | endpoint + `?model=` | `XAI_TRANSLATION_URL` or the default endpoint |
| `protocols` | `['realtime']` | none |
| `authSubprotocolPrefix` (Node) | `openai-insecure-api-key.` | `xai-insecure-api-key.` |
| `handshake` | `open`: configure on socket open, audio at once | `session`: wait for `session.created`, then `session.updated` |
| `serverTranscriptFinals` | no: finals assembled at the talk-stop silence | yes: `session.output_transcript.updated` |
| `defaultIdleCloseMs` | 0 | 120 000 |
| `defaultPaceLeadMs` | 1000: chunks pass through as they arrive | 200: bursts are paced |
| `continuousOutput` | yes: pauses arrive as silence, so late speech can be told from a pause | no: nothing is sent between phrases |
| `takesVoice` | false | true |
| `buildSessionUpdate(lang, voice?)` | `{ audio: { output: { language } } }`; `voice` ignored | input/output PCM 24 kHz, `transcription: false`, and `voice`: the direction's (per-source), else `XAI_TRANSLATION_VOICE` unless refused, else none |

Language normalisation is per provider too: `normalizeTargetLanguage(input, provider)`.

### What Is Shared

Everything else is provider-neutral and lives in `TranslatorConnection` and `TranslatorProxy`:

- Opus decoding of the speaker's audio and Opus re-encoding of the translated PCM, with DTX so silence frames are dropped
- Talk boundaries (`talkStart` / `talkStop`) inferred from the translated voice going silent, since neither provider sends an audio boundary event
- RTP timing from the `RtpTimestamper`, which stamps a pause as a gap and, on a provider with continuous output, speech that was only delivered late (by up to 500 ms, within a talk) as contiguous
- Audio levels for the bridge's ssrc-audio-level extension
- Usage reporting from the participant's audio actually appended to the provider
- Silence after a source stops sending: when a participant mutes, the bridge sends no more frames, and neither provider finishes a phrase until it hears the pause after it. The proxy appends up to 1 s of silence once frames have stopped for 500 ms, so the translation of the last words comes out then and not at the unmute. The silence is not reported as usage; the provider takes it as input audio (OpenAI charges for it), at most 1 s each time a source stops for over 500 ms. A source also stops when the bridge discards its silence (a muted sender, digital silence, a source its loudest-speaker filter rejects). Whether the pauses of a sender in Opus DTX count as stops has not been observed: if its frames, about one per 400 ms, reach the proxy they do not, and if the bridge drops them each pause over 500 ms is filled
- Reopening a direction whose session went away on the source's next media frame, paced after a failure or a session the provider dropped before it was usable (within 10 s of creation and under 2 s of audio); the pacing is cleared once a session has carried 2 s of audio

### Close Reasons

A `TranslatorConnection` reports why it closed, and the proxy decides from that whether and how soon to reopen:

| Reason | Meaning | Reopen |
|---|---|---|
| `local` | the proxy closed it (dropped from `sources`) | no |
| `remote` | the provider closed an established session (xAI's idle drop or session cap) | next media frame |

A `remote` close is reopened at once, unpaced: an established session that the provider ends is normally its idle drop or session cap, and pacing it would clip the first second of speech after every one. The line between the two is the connection's age at close, 30 s (`REJECTED_MAX_SESSION_AGE_MS`): a provider that accepts the handshake and drops every session a few seconds in is paced like one that refuses outright, while xAI's own closes at about 5 min and 2 h are far past the floor. What the floor does not cover is a provider that drops every session after more than 30 s; that would be re-dialled once per round trip.

A `sources` event is not "ensure every requested direction is open". It opens the directions that are new; one in its reopen backoff, or one the idle close ended, stays closed through any number of `sources` events until that source sends media, which then reopens it at once. That is deliberate: `sources` fires on every join and leave, and re-dialling on each would start a paid session for every muted participant each time. Nothing on the bridge relies on a `sources` round trip reopening a direction; the bridge only ever learns about a direction from the media and talk events it produces.
| `idle` | the proxy's idle close | next media frame, not on a `sources` event |
| `rejected` | the provider closed it within 30 s of creation | next media frame, paced 1-15 s |
| `error` | a failure (`onError` fired first) | next media frame, paced 1-15 s |

The bridge socket's own close is separate from these: `TranslatorProxy` closes every direction with reason `local` and logs one info line with the bridge's close code. In the Worker that close comes with an `error` event ("Network connection lost."), before or after the close event, because the JVB cuts the TCP connection right after sending its Close frame; that error is logged at debug and, when it came first, recorded in the close line, not reported as a failure; any other bridge error stays at error (see `onBridgeClosed` in `docs/claude/translate.md`).

## Adding a New Backend

A provider that speaks the same `session.*` protocol needs only a spec:

1. Add its id to `TranslationProviderId` and `TRANSLATION_PROVIDERS` in `src/translate/provider.ts`, and a branch in `getTranslationProvider` returning its `TranslationProviderSpec`
2. Add its language normalisation to `normalizeTargetLanguage` and its credentials to `isTranslationProviderAvailable`
3. Add the config fields to `TranslationRuntimeConfig` (`src/translate/runtime.ts`) and resolve them in both runtimes: `src/translate/nodeRuntime.ts` (from `src/config.ts`) and `worker/translationRuntime.ts` (from the Worker env, with the variables declared in `worker/env.d.ts` and forwarded to the container in `worker/containerEnv.ts`)
4. Add it to the `translate` override slot in `worker/providerOverride.ts`, with its credential check
5. Add tests next to `test/unit/translateProvider.test.ts` and `test/unit/TranslatorConnectionXAI.test.ts`, and document it here, in README.md and in `docs/claude/translate.md`

A provider with a different wire protocol needs a second code path in `TranslatorConnection`, which has not been needed yet. Probe the provider live first: the questions that decided this design (does output audio flow during input silence, are transcript deltas cumulative or append-only, when does the final land relative to the audio) can only be answered against the real endpoint.

## Backend Comparison

Measured on the same 46 s English sample translated to Spanish, replayed through the proxy at real time.

### Latency

| Backend | Connect | First audio | Notes |
|---|---|---|---|
| OpenAI | 0.5-1.5 s | 0.9-1.8 s | continuous output, sentence-level finals |
| xAI | 0.3 s | 3.1-3.2 s | one burst per phrase, finals before the audio |

### Quality

On the sample OpenAI's translation read better and kept sentences whole; xAI produced 21 phrase-level finals against OpenAI's 6, so its captions are choppier, but it kept a technical term ("endpoint") that OpenAI translated literally. Both produced about the same amount of translated audio. Run your own sample with `scripts/replay-dump.cjs` against both before choosing.

### Cost

List prices at the time of writing:
- **OpenAI:** $0.034 per minute of audio
- **xAI:** $0.05 per minute, billed on the greater of audio duration and wall-clock session time, idle included. The idle close bounds the wall-clock part; a direction that stays open for a muted participant still costs the idle period each time it is opened

### Language Support

- **OpenAI:** 13 target languages (see above)
- **xAI:** any BCP-47 tag, but see the caveat under "Supported target languages" in the xAI section: only 20 language codes are documented for its TTS, and an unlisted language may be spoken with a borrowed accent

The client is not told the server's list. jitsi-meet offers the 13 common languages by default and a deployment running xAI can extend the picker with `config.audioTranslation.translationLanguages`.

## Testing

```bash
# Configure the provider
XAI_API_KEY=your-key TRANSLATION_PROVIDER=xai npm run dev

# Replay the sample through /translate, translating to Spanish, saving the translated audio
node scripts/replay-dump.cjs resources/sample.jsonl \
  "ws://localhost:8080/translate?sessionId=test&sendBack=true&sendBackInterim=true&provider=xai" 1 \
  --translate=es --save-audio=/tmp/xai-es --ci
```

Unit tests: `test/unit/translateProvider.test.ts` (specs and resolution), `test/unit/TranslatorConnectionXAI.test.ts` (handshake, finals, idle close, close reasons), `test/unit/TranslatorProxy.test.ts` (reconcile, reopen, pacing). The integration matrix (`npm run test:integration -- --endpoint=translate --provider=...`) runs each provider against the live endpoint when its key is set.

## Troubleshooting

### Upgrade refused
- `Invalid translation provider` (1008 / 400): the `provider` parameter names something other than `openai` or `xai`
- `not available: its API key is not configured` (1011 / 503): set `OPENAI_API_KEY` / `XAI_API_KEY` (or the `*_TRANSLATION_API_KEY` variant) for that provider

### xAI answers 403 on every connect
The key's team lacks the realtime-translation entitlement; xAI has to enable it per team. The key itself can be valid for STT and chat and still get this.

### xAI direction fails with a handshake timeout
`session.updated` did not arrive within 10 s of `session.created`. Check the `session.update` payload against xAI's current schema (a rejected field is answered with an `error` event, logged as `xAI sent error message`).

### Directions keep closing and reopening on xAI
Every 120 s for a muted participant is the idle close working as intended. Every ~5 min for a participant who is talking means the audio is not reaching xAI; check the decoder and the `session.updated` gate.

### Translated audio stutters, or the transcript is complete but the audio is not
xAI delivers audio far faster than real time in bursts, OpenAI in chunks of about 400 ms at about real time; the `RtpTimestamper` lays it onto a continuous timeline and the `MediaPacer` releases it to the bridge at real time plus the lead (`TRANSLATION_PACE_LEAD_MS`, else the provider's default: 200 ms for xAI, 1000 ms for OpenAI, which lets OpenAI's chunks through as they arrive). Before the pacer, an xAI phrase of more than about 4 s arrived at the client in a fraction of a second, overflowed its jitter buffer and was partly discarded, while the segment transcript arrived complete: a complete caption over clipped audio is the signature. Check the pacer is on (`TRANSLATION_PACE_LEAD_MS` not 0) and see the talk-boundary and `RtpTimestamper` notes in `docs/claude/translate.md`. Two warnings name the other ways translated audio is dropped on purpose: "more than 15 s behind real time" (a continuous speaker outran the translation; the oldest 3 s are skipped as a block, and the direction's total is logged at close) and "closing ... still queued: released N frame(s) at once, dropped M" (a direction closed with more than 3 s queued, the tail beyond what a jitter buffer holds). Every frame dropped with a listener present also counts in the OTel counter `otp_translation_paced_frames_dropped_total{reason}` on the container (`overflow` at the cap, `close` beyond the flush cap at close); the Worker's metric sink is a no-op, so there the two warnings and the total at close are the only record. The same "closing ... still queued" line at info with "(no listener)" is a direction closed because the bridge socket or the synthetic source went away: nothing was lost to a listener, and it is not counted.
