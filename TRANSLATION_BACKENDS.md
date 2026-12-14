# Translation Backends

The `/translate` endpoint translates speech to speech: a participant's Opus audio goes in, translated audio in the target language comes back, with the target-language transcript alongside. opus-transcriber-proxy can run it on one of three providers, chosen per deployment or per connection. This document is the `/translate` counterpart of [BACKENDS.md](BACKENDS.md), which covers the transcription backends behind `/transcribe`.

Text translation of transcripts (the `translation-result` messages on `/transcribe`, `ENABLE_TEXT_TRANSLATION`) is a different feature with its own providers; see [docs/claude/text-translation.md](docs/claude/text-translation.md).

## Available Backends

OpenAI and xAI serve the same realtime protocol: the client sends `session.update`, `session.input_audio_buffer.append` (base64 PCM16 mono 24 kHz) and `session.close`; the server streams `session.output_audio.delta` (base64 PCM16 24 kHz) and `session.output_transcript.delta`. Gemini speaks the Gemini Live API protocol (`setup`, `realtimeInput.audio`, `serverContent`). One `TranslatorConnection` code path serves all three: each provider's `TranslationProviderSpec` (`src/translate/provider.ts`) builds its messages and turns its server messages into provider-neutral events, and `TranslatorConnection` acts only on those events.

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
- Output audio arrives in chunks of about 400 ms at about real time: never more than about 0.5 s ahead, and many chunks arrive 10-130 ms after the previous chunk's audio has played out (measured). With no lead configured, audio that stays within 1 s of real time is forwarded as it arrives: the listener's jitter buffer adapts to the chunk pattern and hides that lateness, where pacing the chunks out at a 200 ms lead exposes it as breaks in the voice. Several times a minute that lateness is over the timestamper's 100 ms gap threshold (100-200 ms measured); such a chunk keeps a contiguous RTP timestamp, so the listener's jitter buffer plays it late, where a timestamp gap would be a hole in a word. The direction logs the count and total of these at close ("chunk(s) came late within a talk")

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

### Google Gemini
Uses Google's live speech-to-speech translation model `gemini-4-live-translate` over the Gemini Live API (`wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`). Docs: https://aistudio.google.com/docs/live-api/live-translate and https://aistudio.google.com/docs/models/gemini-4-live-translate.

**Features:**
- 78 target languages from a fixed list (more than OpenAI's 13)
- By default the translated speech copies the voice of the speaker; a prebuilt voice is optional
- Continuous output audio at about real time, like OpenAI
- Transcript fragments with no server final, so the final is assembled by the proxy, as for OpenAI
- Fast connect: `setupComplete` 0.1-0.25 s after the socket opens (measured)

**Configuration:**
```bash
GEMINI_API_KEY=your-key-here
GEMINI_TRANSLATION_API_KEY=       # Separate key for translation (optional; falls back to GEMINI_API_KEY)
GEMINI_TRANSLATION_MODEL=gemini-4-live-translate
GEMINI_TRANSLATION_VOICE=         # Prebuilt voice name, for example Kore (optional; unset = copy the speaker's voice)
GEMINI_TRANSLATION_ECHO_TARGET_LANGUAGE=false   # true = speak speech that is already in the target language again
TRANSLATION_IDLE_CLOSE_MS=100000  # Close a direction with no media for this long (default for Gemini; 0 disables)

# Make Gemini the default provider
TRANSLATION_PROVIDER=gemini
```

The key is an AI Studio (Gemini API) key, the same kind the Gemini transcription backend uses.

**Supported target languages:** the 78 languages of the model's list, in 79 codes (Norwegian is listed as `no` and `nb`): `af`, `ak`, `sq`, `am`, `ar`, `hy`, `az`, `eu`, `be`, `bn`, `bg`, `my`, `ca`, `zh-Hans`, `zh-Hant`, `hr`, `cs`, `da`, `nl`, `en`, `et`, `fil`, `fi`, `fr`, `gl`, `ka`, `de`, `el`, `gu`, `ha`, `he`, `hi`, `hu`, `is`, `id`, `it`, `ja`, `jv`, `kn`, `kk`, `km`, `rw`, `ko`, `lo`, `lv`, `lt`, `mk`, `ms`, `ml`, `mr`, `mn`, `ne`, `no`, `nb`, `fa`, `pl`, `pt-BR`, `pt-PT`, `pa`, `ro`, `ru`, `sr`, `sd`, `si`, `sk`, `sl`, `es`, `su`, `sw`, `sv`, `ta`, `te`, `th`, `tr`, `uk`, `ur`, `uz`, `vi`, `zu`. The match is case-insensitive. The proxy also maps:
- `zh`, `zh-CN`, `zh-SG`, `zh-MY` to `zh-Hans`, and `zh-TW`, `zh-HK`, `zh-MO` to `zh-Hant`
- `pt` to `pt-BR` (jitsi-meet's default picker sends `zh` and `pt`), and the Portuguese of the other Portuguese-speaking countries (`pt-AO`, `pt-MZ` and others) to `pt-PT`
- the legacy codes `tl`, `iw`, `in` to `fil`, `he`, `id`
- a longer tag to the longest prefix of it that is in the list or above (`zh-Hans-CN` to `zh-Hans`, `iw-IL` to `he`, `es-MX` to `es`)
- English names, as for the other providers (`spanish`)

Two requests for one source that map to the same code (`pt` and `pt-BR`, `zh` and `zh-CN`) share one direction, whose output tag is the last of them; the other output source gets nothing, and the proxy logs a warning once for the pair. Whether jitsi-meet can request both forms in one conference was not checked.

Anything else is refused at connect, so the direction is never opened. The server itself accepts a setup with an unknown code and then closes the session with 1007. That would be a reopen loop: paced by the backoff, but each try is a session start.

Transcript messages carry the language code that the bridge requested (`zh`), not the code sent to Gemini (`zh-Hans`): jitsi-meet shows a translation only when its language is the one it requested.

**Technical Details:**
- The client sends `setup` on open (`generationConfig.responseModalities: ["AUDIO"]`, `generationConfig.translationConfig.targetLanguageCode`, `generationConfig.translationConfig.echoTargetLanguage` when it is on, `outputAudioTranscription: {}`, and `generationConfig.speechConfig` when a voice is configured). Audio is held in the pending-PCM buffer until the server answers `setupComplete` (`handshake: 'setup'`). A handshake that does not complete within 10 s fails the direction
- **Authentication.** The key is not a bearer token. Both runtimes send it in the `x-goog-api-key` header, so it is never part of a URL. The Worker sets the header on the fetch upgrade. Node's global WebSocket (undici) takes `headers` in its init object (`new WebSocket(url, { protocols, headers })`); the DOM type does not declare it
- Input is the 24 kHz PCM16 mono that the proxy decodes for every provider, sent as `realtimeInput.audio` with `mimeType: audio/pcm;rate=24000`. The docs name 16 kHz; 24 kHz was measured to work as well, with the same latency and quality
- The server sends its JSON in binary frames. The Node runtime sets `binaryType = 'arraybuffer'` so that a frame decodes synchronously and the messages stay in order; the Worker gets an ArrayBuffer by default
- Output audio comes as `serverContent.modelTurn.parts[].inlineData` (`audio/pcm;rate=24000`), one 250 ms chunk about every 250 ms. Audio in another format fails the direction (logged at error, metric `gemini_api_error` with `errorType` `audio_format`): the encoder takes only PCM16 24 kHz, and a session that plays nothing must not stay open. It is continuous, also during input silence (18.5 s out for 20 s in, measured), so the DTX path drops the silence and the talk boundaries come from the silence timer, as for OpenAI. The first audio comes about 2 s after the first speech
- `serverContent.outputTranscription.text` comes about once a second as an append-only fragment. The server sends no final, no `turnComplete` and no `generationComplete` (measured), so the final is the run's fragments concatenated at the talk-stop silence (`finalizePendingTranscript`)
- The server also sends, unasked, `inputTranscription` (the source text), an empty `serverContent` with `usageMetadata` every second, and `sessionResumptionUpdate` every second. The proxy does not use them (logged at debug)
- A refused setup is reported only as a close frame, with the reason as text. The spec's `closeFailure` turns these into an `error` close, with the reason logged at error:
  - 1007: a bad setup (for example "target_language_code is not a valid BCP-47 language code")
  - 1008 other than the inactivity close: an unknown model is refused this way at once ("models/<name> is not found for API version v1beta ...", measured). The log line then names `GEMINI_TRANSLATION_MODEL`. Each reopen fails the same way, paced by the backoff, until the setting is fixed
  - 1011 and 1013: a server error, or an overload
- An unknown `GEMINI_TRANSLATION_VOICE` is accepted: the server answers `setupComplete` and sends translated audio (measured 2026-12-11)
- A close with another unexpected code is logged at warn and counted as `gemini_api_error` with `errorType` `close_<code>`
- A session counts as usable for the reopen pacing only after it has taken 2 s of audio **and** sent translated speech back (a voice frame, not DTX silence)
- **Session cap.** A session lasts at most 60 min. Before the cap the server sends `goAway` with `timeLeft` (documented as about 50 s). The connection then closes at the next pause: no translated speech plays and the source has been quiet for 5 s. Gemini speaks a translation about 2 s after the speech, so the quiet period is well above that lag: if no translated speech plays after it, the translation of the last speech has come out, or there was none. At the latest, the connection closes 5 s before `timeLeft` runs out; only a speaker who talks without a 5 s pause for the whole window reaches that deadline, and then the translation still in flight, up to about 2 s, is lost. The close is `remote`, so the proxy reopens the direction on the next media frame; the frames that arrive during the connect (about 0.3 s to `setupComplete`) are buffered, not lost. The `goAway` path is covered by unit tests only: a 60-minute live run was not made
- **Idle close.** The docs say the server closes a session with 1008 ("client inactivity") after 120 s without a client message. A live probe that sent 2 s of audio and then nothing was still open after more than 10 min, so the documented close was not seen. The proxy closes a direction with no media for 100 s (`TRANSLATION_IDLE_CLOSE_MS`) anyway, so that the close is its own (reason `idle`, reopened on the next frame) if the server starts to enforce the limit. The cost is on the reopen: the first frames after the silence wait for the connect and `setupComplete`, about 0.3 s, buffered rather than lost. A 1008 inactivity close is treated as a provider drop (`remote`), not as a failure, and logged at info
- `echoTargetLanguage` (`GEMINI_TRANSLATION_ECHO_TARGET_LANGUAGE`): by default the model stays silent when the speaker already speaks the target language; with `true` it speaks that speech again. Google notes that `true` can add artifacts from background noise or music
- Per-source voices (`XAI_TRANSLATION_VOICES`) do not apply: they are xAI voice names, and the default already copies each speaker's voice

## Architecture

### Provider Selection

`TRANSLATION_PROVIDER` picks the deployment default (`openai` when unset). A connection can name its own with the `provider` URL parameter:

```
wss://host/translate?sessionId=...&provider=xai
```

Unlike `/transcribe`, there is no priority list and no fallback: every direction of a connection uses one provider, and a provider the deployment has no key for would fail every direction at connect, so the upgrade is refused early. An unknown provider is the client's error (close 1008 on the container, HTTP 400 on the Worker); a known one with no key is the deployment's (1011 / 503), which the bridge may retry.

In the Cloudflare deployment an operator can move new `/translate` sessions to another provider without a release through the KV override (`translate:provider-override`); see "Provider overrides" in [docs/claude/cloudflare.md](docs/claude/cloudflare.md).

The same KV namespace can also override the `/translate` settings (`OPENAI_TRANSLATION_MODEL`, `XAI_TRANSLATION_URL`, `XAI_TRANSLATION_VOICE`, `XAI_TRANSLATION_VOICES`, `GEMINI_TRANSLATION_MODEL`, `GEMINI_TRANSLATION_VOICE`, `GEMINI_TRANSLATION_ECHO_TARGET_LANGUAGE`, `TRANSLATION_IDLE_CLOSE_MS`, `TRANSLATION_TALK_SILENCE_TIMEOUT_MS`, `TRANSLATE_TRANSCRIPTS`, `TRANSLATION_USAGE_REPORT_INTERVAL_MS`), under `config:<NAME>`. The Worker serves `/translate` itself, so a change applies to the next connection. See "Config overrides" in [docs/claude/cloudflare.md](docs/claude/cloudflare.md). Both kinds of override need the `CONFIG_KV` binding in the wrangler config of the Worker.

### Provider Spec

`TranslationProviderSpec` (`src/translate/provider.ts`) is what a provider contributes:

| Field | OpenAI | xAI | Gemini |
|---|---|---|---|
| `url` | endpoint + `?model=` | `XAI_TRANSLATION_URL` or the default endpoint | the Live API endpoint, with no key |
| `protocols` | `['realtime']` | none | none |
| `auth` | `bearer`, Node subprotocol prefix `openai-insecure-api-key.` | `bearer`, Node subprotocol prefix `xai-insecure-api-key.` | `header`: `x-goog-api-key`, in both runtimes |
| `handshake` | `open`: configure on socket open, audio at once | `session`: configure on `session.created`, audio after `session.updated` | `setup`: configure on socket open, audio after `setupComplete` |
| `serverTranscriptFinals` | no: finals assembled at the talk-stop silence | yes: `session.output_transcript.updated` | no |
| `defaultIdleCloseMs` | 0 | 120 000 | 100 000 |
| `takesVoice` | false | true | false |
| `buildConfigureMessage(lang, voice?)` | `{ audio: { output: { language } } }`; `voice` ignored | input/output PCM 24 kHz, `transcription: false`, and `voice`: the direction's (per-source), else `XAI_TRANSLATION_VOICE` unless refused, else none | the `setup` message; `voice` ignored, `GEMINI_TRANSLATION_VOICE` used |
| `buildAudioMessage(pcm)` | `session.input_audio_buffer.append` | `session.input_audio_buffer.append` | `realtimeInput.audio` |
| `parseMessage(msg)` | `session.*` (and `error`) → events | `session.*` (and `error`) → events | `setupComplete`, `serverContent`, `goAway`, `error` → events |
| `closeFailure(code, reason)` | never | never | 1007, 1008 other than inactivity, 1011, 1013 |

`parseMessage` returns `TranslationProviderEvent`s: `configure` (send the configuration now), `ready` (audio may flow), `audio`, `transcriptDelta`, `transcriptFinal`, `goAway`, `error` and `other` (logged at debug). `TranslatorConnection` acts only on these. It decodes a text frame or a binary frame (ArrayBuffer) to JSON before it calls `parseMessage`.

Language normalisation is per provider too: `normalizeTargetLanguage(input, provider)`.

### What Is Shared

Everything else is provider-neutral and lives in `TranslatorConnection` and `TranslatorProxy`:

- Opus decoding of the speaker's audio and Opus re-encoding of the translated PCM, with DTX so silence frames are dropped
- Talk boundaries (`talkStart` / `talkStop`) inferred from the translated voice going silent, since no provider sends an audio boundary event
- RTP timing from the `RtpTimestamper`, which stamps a pause as a gap and speech that was only delivered late (by up to 500 ms, within a talk) as contiguous
- Audio levels for the bridge's ssrc-audio-level extension
- Usage reporting from the participant's audio actually appended to the provider
- Silence after a source stops sending: when a participant mutes, the bridge sends no more frames, and OpenAI and xAI do not finish a phrase until they hear the pause after it (not measured on Gemini). The proxy appends up to 1 s of silence once frames have stopped for 500 ms, so the translation of the last words comes out then and not at the unmute. The silence is not reported as usage; the provider takes it as input audio (OpenAI and Gemini charge for it as input audio), at most 1 s each time a source stops for over 500 ms. A source also stops when the bridge discards its silence (a muted sender, digital silence, a source its loudest-speaker filter rejects). Whether the pauses of a sender in Opus DTX count as stops has not been observed: if its frames, about one per 400 ms, reach the proxy they do not, and if the bridge drops them each pause over 500 ms is filled
- Reopening a direction whose session went away on the source's next media frame, paced after a failure or a session the provider dropped within 30 s of creation; the pacing is cleared once a session has carried 2 s of audio and sent translated speech back (a voice frame, not DTX silence)

### Close Reasons

A `TranslatorConnection` reports why it closed, and the proxy decides from that whether and how soon to reopen:

| Reason | Meaning | Reopen |
|---|---|---|
| `local` | the proxy closed it (dropped from `sources`) | no |
| `remote` | the provider closed an established session (xAI's idle drop or session cap, Gemini's inactivity close), or the connection closed itself after a Gemini `goAway` | next media frame |
| `idle` | the proxy's idle close | next media frame, not on a `sources` event |
| `rejected` | the provider closed it within 30 s of creation | next media frame, paced 1-15 s |
| `error` | a failure (`onError` fired first), including a close frame that the spec's `closeFailure` names a failure (Gemini 1007, 1008 other than inactivity, 1011, 1013) | next media frame, paced 1-15 s |

A `remote` close is reopened at once, unpaced: an established session that the provider ends is normally its idle drop or session cap, and pacing it would clip the first second of speech after every one. The line between the two is the connection's age at close, 30 s (`REJECTED_MAX_SESSION_AGE_MS`): a provider that accepts the handshake and drops every session a few seconds in is paced like one that refuses outright, while xAI's own closes at about 5 min and 2 h are far past the floor. What the floor does not cover is a provider that drops every session after more than 30 s; that would be re-dialled once per round trip.

A `sources` event is not "ensure every requested direction is open". It opens the directions that are new; one in its reopen backoff, or one the idle close ended, stays closed through any number of `sources` events until that source sends media, which then reopens it at once. That is deliberate: `sources` fires on every join and leave, and re-dialling on each would start a paid session for every muted participant each time. Nothing on the bridge relies on a `sources` round trip reopening a direction; the bridge only ever learns about a direction from the media and talk events it produces.

The bridge socket's own close is separate from these: `TranslatorProxy` closes every direction with reason `local` and logs one info line with the bridge's close code. In the Worker that close comes with an `error` event ("Network connection lost."), before or after the close event, because the JVB cuts the TCP connection right after sending its Close frame; that error is logged at debug and, when it came first, recorded in the close line, not reported as a failure; any other bridge error stays at error (see `onBridgeClosed` in `docs/claude/translate.md`).

## Adding a New Backend

A new provider needs only a spec, whatever its wire protocol:

1. Add its id to `TranslationProviderId` and `TRANSLATION_PROVIDERS` in `src/translate/provider.ts`, and a branch in `getTranslationProvider` returning its `TranslationProviderSpec`. A provider of the `session.*` protocol reuses `sessionAudioMessage` and `parseSessionMessage`; one with another protocol supplies its own `buildConfigureMessage`, `buildAudioMessage`, `parseMessage` and `closeFailure`, in a module of its own as `src/translate/geminiProvider.ts` does (add the module to `CORE_FILES` in `scripts/check-worker-safe.mjs`)
2. Add its language normalisation to `normalizeTargetLanguage` and its credentials to `isTranslationProviderAvailable`
3. Add the config fields to `TranslationRuntimeConfig` (`src/translate/runtime.ts`) and resolve them in both runtimes: `src/translate/nodeRuntime.ts` (from `src/config.ts`) and `worker/translationRuntime.ts` (from the Worker env). Declare each variable once, in `WORKER_VARS` (`worker/vars.ts`): that entry forwards it to the container and says whether the KV config override may set it
4. Add it to the `translate` override slot in `worker/providerOverride.ts`, with its credential check
5. Add tests next to `test/unit/translateProvider.test.ts`, `test/unit/TranslatorConnectionXAI.test.ts` and `test/unit/TranslatorConnectionGemini.test.ts`, and document it here, in README.md and in `docs/claude/translate.md`

If the provider needs a behaviour that no event expresses yet (Gemini's `goAway` was one), add an event kind to `TranslationProviderEvent` and handle it in `TranslatorConnection.handleProviderEvent`. Probe the provider live first: the questions that decided this design (does output audio flow during input silence, are transcript deltas cumulative or append-only, when does the final land relative to the audio, how are failures reported) can only be answered against the real endpoint.

## Backend Comparison

Measured on the same 46 s English sample translated to Spanish, replayed through the proxy at real time.

### Latency

| Backend | Connect | First audio | Notes |
|---|---|---|---|
| OpenAI | 0.5-1.5 s | 0.9-1.8 s | continuous output, sentence-level finals |
| xAI | 0.3 s | 3.1-3.2 s | one burst per phrase, finals before the audio |
| Gemini | 0.1-0.25 s to `setupComplete` | about 2 s | continuous output at about real time, one transcript fragment per second |

The Gemini figures come from a direct probe of the API with 16 s of synthetic English speech, not from the 46 s sample.

### Quality

On the sample OpenAI's translation read better and kept sentences whole; xAI produced 21 phrase-level finals against OpenAI's 6, so its captions are choppier, but it kept a technical term ("endpoint") that OpenAI translated literally. Both produced about the same amount of translated audio. Gemini (replayed through the local proxy, 2026-12-11) produced 39 s of Spanish audio (14.3 s and 25.1 s for the two speakers) and 4 finals; its Spanish read correctly, and "endpoint" became "punto final". One final ended mid-sentence ("... Es un" / "gas"): a pause of more than `TRANSLATION_TALK_SILENCE_TIMEOUT_MS` in the translated speech ends a talk, and the final with it, as on OpenAI. With `zh` (mapped to `zh-Hans`) it produced 40 s of audio and Simplified Chinese finals. Run your own sample with `scripts/replay-dump.cjs` against each provider before choosing.

### Cost

List prices at the time of writing:
- **OpenAI:** $0.034 per minute of audio
- **xAI:** $0.05 per minute, billed on the greater of audio duration and wall-clock session time, idle included. The idle close bounds the wall-clock part; a direction that stays open for a muted participant still costs the idle period each time it is opened
- **Gemini:** $3.50 per million input audio tokens and $21.00 per million output audio tokens, at 25 tokens per second each: about $0.0368 per minute ($2.21 per hour) of streamed audio. The `usageMetadata` the server sends every second shows 25 input and 25 output tokens for each second of audio sent, silence included. The free tier of AI Studio is free of charge, and Google may use its data to improve its products

### Language Support

- **OpenAI:** 13 target languages (see above)
- **xAI:** any BCP-47 tag, but see the caveat under "Supported target languages" in the xAI section: only 20 language codes are documented for its TTS, and an unlisted language may be spoken with a borrowed accent
- **Gemini:** 78 languages from a fixed list (see the Gemini section)

The client is not told the server's list. jitsi-meet offers the 13 common languages by default, and a deployment running xAI or Gemini can extend the picker with `config.audioTranslation.translationLanguages`.

## Testing

```bash
# Configure the provider
XAI_API_KEY=your-key TRANSLATION_PROVIDER=xai npm run dev

# Replay the sample through /translate, translating to Spanish, saving the translated audio
node scripts/replay-dump.cjs resources/sample.jsonl \
  "ws://localhost:8080/translate?sessionId=test&sendBack=true&sendBackInterim=true&provider=xai" 1 \
  --translate=es --save-audio=/tmp/xai-es --ci
```

Unit tests: `test/unit/translateProvider.test.ts` (specs, resolution, message parsing), `test/unit/TranslatorConnectionXAI.test.ts` (handshake, finals, idle close, close reasons), `test/unit/TranslatorConnectionGemini.test.ts` (setup, binary frames, close failures, idle close, `goAway`), `test/unit/TranslatorProxy.test.ts` (reconcile, reopen, pacing). The integration matrix (`npm run test:integration -- --endpoint=translate --provider=...`) runs OpenAI and xAI against the live endpoint when their key is set. Gemini is not in the matrix, as on `/transcribe`; replay the sample by hand with `provider=gemini`.

## Troubleshooting

### Upgrade refused
- `Invalid translation provider` (1008 / 400): the `provider` parameter names something other than `openai`, `xai` or `gemini`
- `not available: its API key is not configured` (1011 / 503): set `OPENAI_API_KEY` / `XAI_API_KEY` / `GEMINI_API_KEY` (or the `*_TRANSLATION_API_KEY` variant) for that provider

### Gemini direction fails with "refused the session (close 1007)"
The server refused the `setup`. The reason in the log line names the field. A bad language code cannot get this far (the proxy checks the code against the model's list first). An unknown voice is accepted, not refused.

### Gemini direction fails with "does not know the model"
`GEMINI_TRANSLATION_MODEL` names a model that the Live API does not have (close 1008). Each reopen fails the same way, paced by the backoff. Fix the setting, or unset it to use `gemini-4-live-translate`.

### xAI answers 403 on every connect
The key's team lacks the realtime-translation entitlement; xAI has to enable it per team. The key itself can be valid for STT and chat and still get this.

### xAI direction fails with a handshake timeout
`session.updated` did not arrive within 10 s of `session.created`. Check the `session.update` payload against xAI's current schema (a rejected field is answered with an `error` event, logged as `xAI sent error message`).

### Directions keep closing and reopening on xAI
Every 120 s for a muted participant is the idle close working as intended. Every ~5 min for a participant who is talking means the audio is not reaching xAI; check the decoder and the `session.updated` gate.

### Translated audio stutters, or the transcript is complete but the audio is not
xAI delivers audio far faster than real time in bursts, OpenAI in chunks of about 400 ms at about real time, Gemini continuously at about real time; the `RtpTimestamper` lays it onto a continuous timeline and the `MediaPacer` releases it to the bridge at real time plus the lead (`TRANSLATION_PACE_LEAD_MS`; unset, audio up to 1 s ahead of real time goes out as it arrives, which is OpenAI's case, and a stream that runs further ahead, as xAI's does, is paced at 200 ms until it has stayed within 1 s of real time for 30 s; a direction that was paced says so at info, with a count and total at close). Before the pacer, an xAI phrase of more than about 4 s arrived at the client in a fraction of a second, overflowed its jitter buffer and was partly discarded, while the segment transcript arrived complete: a complete caption over clipped audio is the signature. Check the pacer is on (`TRANSLATION_PACE_LEAD_MS` not 0) and see the talk-boundary and `RtpTimestamper` notes in `docs/claude/translate.md`. Two warnings name the other ways translated audio is dropped on purpose: "more than 15 s behind real time" (a continuous speaker outran the translation; the oldest 3 s are skipped as a block, and the direction's total is logged at close) and "closing ... still queued: released N frame(s) at once, dropped M" (a direction closed with more than 3 s queued, the tail beyond what a jitter buffer holds). Every frame dropped with a listener present also counts in the OTel counter `otp_translation_paced_frames_dropped_total{reason}` on the container (`overflow` at the cap, `close` beyond the flush cap at close); the Worker's metric sink is a no-op, so there the two warnings and the total at close are the only record. The same "closing ... still queued" line at info with "(no listener)" is a direction closed because the bridge socket or the synthetic source went away: nothing was lost to a listener, and it is not counted.
