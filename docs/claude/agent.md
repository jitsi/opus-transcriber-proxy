# Voice agents (/agent)

_Split out of `CLAUDE.md`; see the task table there for which of these documents to read. Keep this file current in the same commit as the code it describes._

The wire contract is in `AGENT_PROTOCOL.md`.

The `/agent` endpoint (Node-only, `ENABLE_AGENT=true` to enable) relays a conference's audio to a
customer's voice-agent WebSocket server and returns the agent's audio to the bridge:

```
Bridge WebSocket (/agent)
    ↓
AgentProxy (agentproxy.ts) - one per connection
    ├─ Dials OUT to the customer endpoint named by the dial config it fetches by conference + agentId
    │  from the provisioning API (agent/ProvisioningClient.ts; ?endpoint= in dev). wss:// enforced
    │  unless AGENT_REQUIRE_WSS=false; endpoint.authorization sent as the Authorization header.
    ├─ Per participant source: OpusDecoder → PCM16 mono 24 kHz → mediajson `start`/`media`
    │  to the customer (start carries mediaFormat + customParameters from the query params)
    │  (`fanIn: "mix"`: every source → AgentMixer (agent/mix/) → one stream on the tag `mix`)
    ├─ Return path: customer `media` (base64 PCM16 24 kHz) → OpusEncoder (DTX) →
    │  MediaPacer (src/MediaPacer.ts) → RtpTimestamper → tagged `media` + talk boundaries
    │  to the bridge (the tag is the agent's synthetic source from `sources.requests`)
    └─ Chat, for an agent invited with it: the provisioning API's chat stream (agent/chatStream.ts) →
       `chat` to the customer, and the customer's `chat` → the provisioning API → the room's chat
```

The upgrade is gated by `AGENT_SHARED_SECRET` (the bridge sends it as `X-Agent-Token`); without it `/agent` refuses every
upgrade with 503 unless `AGENT_ALLOW_UNAUTHENTICATED=true` (dev only), and either way this is logged once at startup, not per
upgrade. The dial config is resolved by `agent/dial.ts` into a `DialResolution`: a transient failure (the provisioning API
unreachable, 5xx, or answering without JSON or `endpoint.url`, all the API's problem rather than the agent's) refuses the upgrade
with HTTP 400, which the bridge retries up to its agent reconnect cap; a permanent one (the agent gone, a conference haproxy routing cannot place, an agent config the relay
cannot act on: a non-wss URL, a URL with credentials, an unknown encoding or fan-in, or the endpoint guard) accepts the upgrade,
reports `failed` once (not for a gone or unroutable agent) and closes with 4002, so the bridge stops redialing instead of retrying for
minutes with nothing reported. The SSRF guard classifies addresses with `ipaddr.js` (private, loopback, link-local, CGNAT,
multicast, reserved, and the NAT64/6to4/Teredo embeddings all count as non-public) and the outbound socket uses a
`request-filtering-agent`, which checks the address actually connected to, closing the DNS-rebinding gap of the pre-dial
lookup; `AGENT_ALLOW_PRIVATE_ENDPOINTS` relaxes both. Two more limits are the deployment's own, checked before any
lookup (`endpointPortError` and `hostDenied` in `agent/endpointGuard.ts`, called from `server.ts`): a port outside
`AGENT_ALLOWED_PORTS` (a URL without a port counts as its
scheme's default, 443 for `wss`), and a host in `AGENT_DENIED_HOSTS`, which is refused even when the allowlist or
`AGENT_ALLOW_PRIVATE_ENDPOINTS` would accept it. The deny list matches the hostname as the URL writes it, with or without a
trailing dot, and not what the name resolves to: a name outside a denied zone that points into it (a CNAME, or an A record
for the same address) passes. So the list is defense in depth and not a boundary: a deployment's own hosts must not give
the relay's address any trust. An address entry is compared as an address, so it matches an IPv4-mapped IPv6 spelling of
it too. A denied host fails with the reason of a host that does not answer, `endpoint unreachable`, and the relay's
log says it was the list. A port or an allowlist refusal comes first and keeps its own wording, so neither tells a denied
host from another. This keeps the answer from naming the list; it does not make the list unknowable: a denied host that is
up still reports unreachable, and a made-up name answers `could not be resolved` outside a denied zone and
`endpoint unreachable` inside one. A URL with a username or password is refused by `agent/dial.ts`: `ws`
would send it as Basic auth, and the secret's place is `endpoint.authorization`. Logs name the customer endpoint by host only, and the debug header dumps mask credential headers, as does the session-parameters line (`redactCredentials`). Lifecycle reports for one session are chained so they post in order, a
session reports a terminal state (`failed` or `ended`) once, and `AgentProxy` ignores customer messages once closed.
A `failed` report carries a `code` (`AgentFailureCode`: `endpoint_unavailable` for a failed dial, for a host the guard finds no
address for and for a denied host, whose code like its reason is that of a host that does not answer; `invalid_config` for a
dial config the relay cannot act on and for the guard's other refusals; `protocol_violation`
for a broken media contract) next to its reason: the provisioning
API passes it on in `agent.failed`, so a consumer that sorts failures does not have to match the reason's wording.
The guard returns the code with its reason (`EndpointRefusal`, from `endpointPortError` too), so a new refusal has to choose
one; the denied host's is set where it is refused, in `server.ts`. `report()` takes a
code only with `failed`. Every failed dial is `endpoint_unavailable` (`failDial`), whatever stopped it: an HTTP `401` and a
private address refused at connect time by the filtering agent share the code of a host that is down, which
`AGENT_REST_API.md` tells consumers.
It only notes the endpoint socket's `error` at debug then too, and fails no dial: `ws` reports a handshake that the proxy's own close
aborted (the bridge left, or a shutdown, while the dial was pending) as an error, which used to report `failed` and so
ended an agent the bridge would have redialled.
The socket to the customer endpoint has `AGENT_DIAL_TIMEOUT_MS` to open, counted from the dial and covering the lookup,
TCP, TLS and the handshake (`agent/endpointSocket.ts`). It is a timer of the relay's own and not `ws`'s
`handshakeTimeout`, which counts only the time the socket is idle: an endpoint that sent a byte now and then would keep
that one from ever expiring. At the deadline the pending socket is terminated, which `ws` reports as an `error` and then
`close`, so it fails the dial as any unreachable endpoint does. The reason of a failed dial that leaves the relay (the bridge leg's close reason and the status report) is
`endpoint refused: HTTP <status>` or `endpoint unreachable` and nothing more (`dialFailureReason`): the raw error names
the addresses and ports the relay tried, so it goes to the relay's log only, as `agent: endpoint WebSocket error: ...`
and as the session's `error` event, which `server.ts` logs with the endpoint host.
Status reports retry five times with doubling backoff, with a hard deadline and a 64 KiB body cap per request, and count a
give-up in `otp_agent_status_reports_given_up_total`; permanent dial failures count in `otp_agent_dial_failures_total`.

A socket close the proxy did not start is one log line with the close code, the reason (the peer's string, quoted so it
cannot split the line) and `wasClean`: `agent: endpoint WebSocket closed: ...` at warn, because the bridge leg then closes
with no reason and the bridge redials, so nothing else records why; `agent: bridge WebSocket closed: ...` at info. Neither
line is logged for a close the proxy starts: its cause (`end`, a failed dial, a contract violation, an `error` on the endpoint
socket) is logged where it is decided.

In PCM mode with the `per-source` or `dominant` fan-in, each `media` to the customer has the relay's own per-source
`chunk` counter and the `timestamp` of the latest bridge packet of that source (`state.lastTimestamp`). The bridge
writes `timestamp` as a decimal string, so it is read with `wireInteger` (`src/translate/wireInteger.ts`); a packet
whose timestamp is not an integer keeps the last one. The `mix` fan-in sends one summed stream with its own
numbering (see the mix section below).

An agent invited with `mediaFormat.encoding: "audio/opus"` (dial config `mediaFormat`, `agent/mediaFormat.ts`)
skips both codecs: participant packets go to the customer as exported, and the
customer's packets, which must be one 20 ms Opus packet of ≤ 1275 bytes per `media` (TOC-checked), go straight to the
pacer. Only the agent's single stream is decoded: to reject packets that don't decode, to drop silence (≤ 2-byte DTX
packets and anything quieter than level 95) and for the RFC 6464 level the bridge's speaker detection reads. A
contract violation closes the customer socket with 1008 and fails the session (`failed`, bridge close 4002); an
encoding in the dial config the relay doesn't know fails the dial (`failed` reported) rather than falling back to PCM.
The pacer holds at most 60 s of agent audio, and customer messages are capped at 1 MiB (`maxPayload`). Close reasons are
cut by UTF-8 bytes (`agent/closeReason.ts`): `ws` throws above 123 bytes, which would have lost the terminal code on a
non-ASCII error text. A participant decoder that fails to initialise sends the customer a `stop` for that tag (not under the `mix` fan-in,
where the customer never got a `start` for it), counts
`agent_decoder_failure` and drops the tag's media with one warning. Messages queued while the customer socket opens keep
every control message (`start`, `speakers`, ...) and evict the oldest media when the queue is full, and a new `speakers`
replaces a queued one, since only the latest matters and it fires on every speaker change; media dropped there or
by the per-source and return-path buffers counts `agent_media_dropped` and warns once.

In Opus mode `forwardOpus` reads the bridge's `chunk` and `timestamp` with `wireInteger` (the bridge writes decimal
strings) and sends numbers; a packet without both is not forwarded. The customer gets the bridge's `chunk`, so a gap
is a lost packet, and a packet that arrives late goes out with its lower number (the customer can still put it in
order). One case is renumbered: the bridge's numbering starts again with a `start` event for a source that already
sends, and can then begin far below the old numbers (see `protocol.md`). `AGENT_PROTOCOL.md` tells the customer that
the numbering does not start again, so the `start` sets `chunkRestarted` on the source, and the next packet sets
`chunkOffset` so that it gets the number after the highest chunk sent (`lastSentChunk`, kept as a maximum so that a
late packet before the restart does not move it back). A loss across the restart is thus not visible to the
customer. No second customer-leg `start` is sent. A numbering that starts again with no `start` gets the same offset
(`ChunkOrder`, see `protocol.md`), with one warning for the source. That path is a safety net with limits, which
`protocol.md` lists: up to ten packets can go out with lower numbers before the offset applies. The flag is set in
Opus mode only: PCM mode sends the relay's own counter.

The bridge sends agent connects a `speakers` event (the exported sources in its recent-speaker order, the dominant
speaker first, plus `silence`) whenever the order changes and once on connect; the relay passes it on to the customer
as a hint in every fan-in. An agent invited with `fanIn: "dominant"` (dial config `fanIn`, `agent/fanIn.ts`) hears
only the first listed source: `AgentProxy.fansIn` drops the other sources' media (PCM and Opus
alike), the frames keep their own tags, and the selection is the bridge's, so the relay measures no levels itself. An
empty order (nobody has spoken) forwards nothing; no order at all (an older bridge) forwards every source with one
warning. `info.fanIn` announces the policy. The protocol version is `1.3` (additive on `1.0`).

## The mix fan-in (`agent/mix/`)

The mix is the default: `defaultAgentFanIn` gives it to a dial config that names no fan-in (`agent/dial.ts`), and
per-source to one that asks for Opus, which cannot be mixed. The provisioning API applies the same rule at invite,
so a dial config arrives without one only from the dev `?endpoint=` path or a provisioning API older than fan-ins.

An agent invited with `fanIn: "mix"` gets one PCM stream on the tag `mix`: the sum of every source the bridge
forwards. `AgentProxy.handleBridgeMedia` hands each packet to the `AgentMixer` and sends nothing on the source's
own tag; the mixer calls back with a frame for each tick that has audio, or for every tick with `continuous`
(`sendMixFrame`), and with the set of sources in a talk (`handleMixedChange`, sent to the customer as
`speakers.mixed`). `mix` with `audio/opus` fails the dial; an `AgentProxy` built with that pair all the same runs,
and announces, the per-source fan-in.

- **The bridge selects, the relay mixes what arrives.** The exporter has no level filter of its own, but the
  bridge's `route-loudest-only` drops everyone outside the loudest few at ingress, before any exporter sees the
  packet, and `discard-silence` drops silence after a few packets. With `num-loudest = 3` that is at most the
  three loudest plus the dominant speaker, so the relay does no ranking of its own; `maxSpeakers` (off by
  default) is a guard for a deployment whose bridge forwards everyone. The relay cannot bring back what the
  bridge dropped.
- **Placed by the sender's clock** (`SourceTrack`). A packet is decoded on arrival (the decoder stays warm) and
  its audio goes where its RTP timestamp says, relative to an anchor set at the start of each talk ("this
  timestamp plays `bufferMs` from now"). Arrival jitter up to the buffer never reaches the output. A new talk (an
  RTP gap above `talkGapMs`) sets a new anchor, which is what removes clock drift and the delay picked up during
  the talk before. A frame is sent when its end is due, so the mix is later than its sources by `bufferMs` plus
  up to one frame.
- **A late packet moves its talk later; it is not dropped** (`lateResyncPackets` 1). The late packet plays as it
  arrives and the rest of the talk follows, so a delay spike costs a pause in that speaker's audio and the
  source's delay becomes the worst delay of the talk so far, until the talk ends. The alternative, to drop late
  packets and set a new anchor one buffer from now, was measured on a recorded session and rejected: it lost
  audio at every spike and added the buffer again each time, until audio had to be skipped.
- **`maxBufferMs` bounds that delay.** A source queued further ahead than it (one spike or burst longer than
  that, or a sender clock that runs fast) moves earlier, to one buffer deep, and the queued audio this puts
  before the playhead is never played (`skippedMs`). It is never less than `bufferMs` + 40 ms:
  `normalizeMixConfig` raises a lower value, so that the two options, each from its own layer, cannot make a
  source in step skip at every packet; the session's log line and `info.mix` show the raised value.
- **A plain sum, not scaled by the number of sources** (`gain: unity`), so nobody's level moves when someone else
  starts or stops; scaling by `1/n` would pump, because the forwarded set changes often (the bridge's energy
  ranking expires a source after 150 ms). WebRTC's `FrameCombiner`, which Chrome mixes remote audio with, sums
  without scaling too. `sqrt` and `average` exist to compare against.
- **A stateless soft clip above a knee** (`limiter.ts`), run only on a frame with two or more sources, so with
  unity gain one speaker alone is bit-exact. It has no gain state, so a loud overlap cannot change the level of
  what follows (a limiter with attack and release would). `clamp` is the bare 16-bit clamp.
- **The clock** (`AgentMixer`) counts ticks from the start (`start + n * frameMs`) and runs every tick that is due
  when its timer fires late, so timer error does not accumulate. More than 25 ticks behind (500 ms at the
  default `frameMs`) it skips ahead rather than send a burst of stale frames, and says so. It starts with the
  first packet, or with the session when `continuous`. Clock and timer are injectable, as in `MediaPacer`.
- **`chunk` and `timestamp` arrive as decimal strings** from the bridge (the VoxImplant-derived mediajson
  fields); `translate/wireInteger.ts` reads both forms. The mix depends on them for ordering, loss detection and
  placement, and says once per source when one is missing. A gap in `chunk` no longer than `concealMs` is
  concealed before the next packet is decoded (in-band FEC when the packet has it). Such a gap is a packet lost
  on the way to the bridge. Audio that the bridge discards itself (silence, a muted sender, a source that is
  not among the loudest) leaves no gap: the bridge renumbers the stream past it before the exporter (see
  `protocol.md`), so only `timestamp` jumps. An old or repeated `chunk` is discarded rather than decoded out of
  order.
- **The numbering of a source starts over** when the bridge sends `start` for it again (a new SSRC under the
  same source name, or a changed payload type; `chunk` is the extended RTP sequence number of one stream state,
  see `protocol.md`): `AgentProxy` passes that `start`
  on (`AgentMixer.restart`), and the track forgets its last `chunk`, takes a new anchor and resets its decoder.
  Without it, a stream that began below the old numbers was discarded as old packets for up to 20 s. A run of
  ten packets that all look old is taken as such a restart too, with one warning. The limits are the ones of
  `ChunkOrder` (`src/translate/chunkOrder.ts`), which the other readers of `chunk` use.
- **What goes wrong is said, counted, and ends the session when the mix cannot work.** A decoder that fails to
  initialise counts `agent_decoder_failure` and its media `agent_media_dropped`, as on the per-source path; a
  packet that does not decode is warned about with its reason, at most every 5 s per source. The customer gets
  no `stop` for a source it was never told about; the source is simply absent from `speakers.mixed`. Three
  decoders failing with none working, or 50 frames in a row failing to mix or to be delivered, emit `error`
  and close the session, so the bridge redials instead of a session that sends nothing and looks alive.
- **Options** (`agent/mixConfig.ts`) are resolved one by one through four layers: the default, the container's
  `AGENT_MIX_*` variable, a KV override of it (`worker/vars.ts` has a row per variable; `agentMixConfig.test.ts`
  checks them against `MIX_OPTIONS` at the edges of every range; like every container variable it applies from
  the container's next start), and the `mix` object of the agent's dial config. A bad variable is reported and
  its default used; a bad inline value fails the dial with the field's name; an unknown inline field is ignored
  with a warning. `MIX_OPTIONS` is typed from `MixConfig`, so an option without a spec, or with one of the wrong
  kind, does not compile. The session logs every value in effect with its layer
  (`agent: mix bufferMs=80 (inline) ...`) and `info.mix` tells the customer the same values.
- **Counts**: every 30 s and when it ends, a mix session hands its counts since the last report to `server.ts`,
  which adds them to `otp_agent_mix_events_total` under the `event` names of `agent/mix/metrics.ts`; when it
  ends it also logs the totals (`agent: mix ended: packets=... latePackets=...`). Each move of an anchor is
  logged at debug.

A frame of agent speech that arrives late is stamped contiguously, not as a gap (`RtpTimestamper.nextFrameTimestamp(continuesSpeech)`, see `translate.md`), for up to 500 ms of lateness and only while the talk is open: `AgentProxy` marks a frame as continuing the previous one unless the speech was broken off between them (`dropSinceVoice`: a DTX or silent frame, a barge-in `clear`, audio dropped at the queue's cap, while the encoder initialises or for want of a tag, an encode failure, the end of the talk). An agent that streams speech in chunks at about real time is then not heard with a hole wherever a chunk came over 100 ms late. An agent's audio is not known to be continuous: one that stops sending for a short pause, where `AGENT_PROTOCOL.md` asks for digital silence between utterances, has a pause shorter than the talk timeout taken as lateness, heard as concealment and not as marked silence. The frames taken as late are counted and logged at info when the session ends ("N frame(s) of agent audio came late within a talk, X ms in total"): many of them mean an agent that streams behind real time, or one that stops sending for its pauses. The agent's pace lead stays short and fixed, where a `/translate` direction starts by passing audio through: audio already released cannot be recalled by a barge-in.

Agent-specific control events on the customer leg: `clear` (barge-in — drops the pacer's queued,
not-yet-released audio; only the ≤ AGENT_PACE_LEAD_MS already released can still play out) and
`mark` (playback checkpoint, echoed back when the pacer releases past it — approximates "played",
the proxy has no client playout feedback). A customer-leg failure closes the bridge socket so the
bridge's Exporter reconnect re-dials the endpoint (session-level retry). The pacer is pure and
clock/timer-injectable (`test/unit/MediaPacer.test.ts`); it is shared with `TranslatorConnection`, which paces translated
audio through it for a different reason (the client's jitter buffer, see **TranslatorConnection** in `translate.md`).

The customer-leg wire contract is **frozen at v1.0** (`jitsi-agent-media`): the gateway advertises
`protocol` + `version` in the `info` message, additive changes stay within the major and both sides
ignore unknown events/fields, and the agent may send `end` to request teardown. Full schema and the
locked design decisions (multi-speaker fan-in, teardown, RTVI) are in `AGENT_PROTOCOL.md`.

## Chat (`agent/chatStream.ts`)

An agent invited with `chat: true` (dial config `chat`) reads the room's public chat and writes to it on its media
socket: a `chat` event in each direction and `info.chat: true`, protocol `1.3`. The chat never touches the bridge.
The meeting server (the provisioning API) decides what an agent may read (consent, end-to-end encryption, its own
rates and length limit) and puts the agent's messages into the room; the relay only carries them:

```
room chat → meeting server → GET chat (server-sent events, held open) → ChatStream → AgentProxy → `chat` to the agent
`chat` from the agent → AgentProxy (checks, one at a time) → POST chat → meeting server → room chat
```

- **`AgentProxy` knows no HTTP.** `AgentProxyOptions.chat` (`AgentChatOptions`) is an `open` that returns a handle
  and a `post`. `agentChat()` in `server.ts` builds both over `ProvisioningClient.openChatStream` and `postChat`,
  with the conference and agent id of the dial URL (the internal ids, as for the status reports), and only for a
  dial config that says `chat: true`, so the dev `?endpoint=` path has no chat.
- **The stream opens when the agent's socket opens and closes with the session** (`openChat`, after `active` is
  reported). A session whose dial failed never opens it. An `open` that throws is logged and the session goes on
  without chat.
- **`ChatStream` keeps the stream up.** It parses the events, hands each `chat` to `AgentProxy`, and reopens a
  stream that dropped with the id of the last block it read whole (`Last-Event-ID`), from which the meeting
  server replays what was missed (the last 32 messages, for 30 s). The delay doubles from 500 ms to 15 s, with up
  to a fifth of jitter, and starts over once a stream stayed open for 30 s. 45 s without a byte (three missed
  keepalives) reopens it. An `end` event, a `404` or a `409` is the end for good: the agent, its room or its chat
  is gone, or a newer session holds the stream (an agent has one stream, and the meeting server ends the older
  with `replaced`; reopening it would take the stream back from the session that replaced this one). Other
  answers (401, 429, 5xx) are retried. A block over 64 KiB breaks the stream, which resumes after that block.
- **Delivery is at most once.** A message from before the stream opened, one past the meeting server's replay
  buffer or its forward rate, and one sent between two sessions (a bridge redial is a new session, whose stream
  starts from now) is not delivered. Nothing is delivered twice.
- **Not paced.** A `chat` to the agent is sent as it arrives. The agent's `chat` never enters the pacer, so
  `clear` does not drop it.
- **What the agent writes is checked, then posted one at a time in the order sent** (`handleAgentChat`). The
  checks, in order: chat is on for the session; the text is not empty and at most `AGENT_CHAT_MAX_LENGTH` bytes,
  and `inReplyTo` is an id (1 to 128 bytes, no control character; `null` counts as none);
  `AGENT_CHAT_MAX_PER_MINUTE` messages in a fixed minute, which starts with the first message after the last
  one ended; at most 16 messages waiting for the meeting server. A message that fails one is dropped and
  counted, and only a message that passes all four uses the minute's count. A post has one attempt (`postChat`), on
  a connection of its own (the API can close a connection kept from an earlier request just as the post is written
  to it, and the post would be lost): no answer, a 5xx or a 429 (the meeting server's own rate, 60 a minute per
  agent by default) is `failed`, any other answer that is not a 2xx is `refused` (400 for a text it does not take,
  404 for an agent that is gone, 409 while end-to-end encryption is on, the agent is not connected or a participant
  holds the agent's id).
  Neither is tried again: the route is not idempotent, so a retry could write the message twice. The session
  continues in every case and the agent is told nothing, because the protocol has no result event.
- **`ended` waits for the chat.** At the agent's `end` the sockets close at once, as before. The `ended` report
  is held until the messages the agent wrote before it have had their answer, because the meeting server takes
  no chat from an agent that ended, and for 10 s at most: a meeting server that is slow to answer must still
  learn that the agent is gone, and it then refuses what is left. With none waiting, the report is sent at once.
- **Chat text is never logged**, at any level, and is in no error message, reason or metric label: a line
  carries a size, a status, a count or the name of an error. The first message of a session that is not valid
  is logged at info with its reason and the later ones at debug, since an agent can send as many as it likes.
  `from.displayName` is what the sender chose and is not verified; `from.id` is the sender's identity.
- **Counts**: `otp_agent_chat_events_total` by `event`. From `AgentProxy` (`AgentChatEvent`): `delivered`,
  `posted`, `dropped_off`, `dropped_invalid`, `dropped_rate_limited`, `dropped_backlog`, `dropped_refused`,
  `dropped_failed`. From `ChatStream` (`ChatStreamEvent`): `stream_opened`, `stream_dropped` (an open stream
  dropped), `stream_failed` (an attempt did not open), `stream_ended` (over for good) and
  `stream_invalid_frame` (a `chat` event that is not a valid message, dropped).

## Environment variables

- `ENABLE_AGENT` - Enable the /agent voice-agent endpoint (default: **false** — it dials out to arbitrary customer WebSocket endpoints, so enabling is an explicit deployment decision). The CF Worker forwards it and the `AGENT_*` vars below to the container when set
- `AGENT_REQUIRE_WSS` - Require wss:// for the customer agent endpoint (default: true; false allows ws:// for dev)
- `AGENT_PACE_LEAD_MS` - How much agent audio (ms) may be released ahead of real time by the pacer (default: 200); bounds how much audio can still play out after a barge-in `clear`. Read by `parsePaceLeadMs`, which shares its rules with the translation lead's `parseTranslationPaceLeadMs`, so a negative or non-integer value is reported and the default used (the pacer refuses a negative lead and `AgentProxy` builds one per session), 1 to 19 is raised to one frame, and over 2 s is accepted with a warning; unlike the translation lead, 0 does not turn the agent pacer off, the pacer raises it to one frame. The pacer's timers are unref'd: queued agent audio does not keep the process alive on its own, the open sockets do
- `AGENT_MIX_*` - This deployment's value for one option of the `mix` fan-in, each overridable per agent in the dial config's `mix` object and from KV: `AGENT_MIX_BUFFER_MS` (60; 0-500), `AGENT_MIX_MAX_BUFFER_MS` (300; 40-2000), `AGENT_MIX_FRAME_MS` (20; 10, 20, 40 or 60), `AGENT_MIX_CONTINUOUS` (false), `AGENT_MIX_MAX_SPEAKERS` (0 = no cap; up to 16), `AGENT_MIX_GAIN` (`unity`; `sqrt`, `average`), `AGENT_MIX_LIMITER` (`soft`; `clamp`), `AGENT_MIX_LIMITER_KNEE_DB` (-3; -12 to 0), `AGENT_MIX_CONCEAL_MS` (120; 0-120), `AGENT_MIX_TALK_GAP_MS` (200; 60-2000), `AGENT_MIX_LATE_RESYNC_PACKETS` (1; 1-50). A value that is not usable is reported at start and the default used. What each does is in `AGENT_PROTOCOL.md` (**Mix options**)
- `AGENT_SHARED_SECRET` - Shared secret gating the /agent WS upgrade; the caller (the bridge, via jicofo's `agent.http-headers`) must send a matching `X-Agent-Token`. Unset, `/agent` refuses every upgrade (503) unless `AGENT_ALLOW_UNAUTHENTICATED=true`
- `AGENT_ALLOW_UNAUTHENTICATED` - Dev opt-in to serve /agent with no shared secret (default: false). An open /agent lets anyone reaching the proxy dial any agent with the customer's credentials and drive its lifecycle reports; never enable it outside a bridge-only network
- `AGENT_ALLOWED_HOSTS` - Comma-separated allowlist of customer endpoint hosts (exact or `.suffix`). Empty = allow any public host (private ranges blocked)
- `AGENT_DENIED_HOSTS` - Comma-separated denylist of customer endpoint hosts, in the syntax of `AGENT_ALLOWED_HOSTS` (an entry matches its host and subdomains). A matching host is refused even when the allowlist accepts it, and before any DNS lookup; a hosted deployment lists its own zones here. It compares the name in the URL and not what it resolves to, so it is defense in depth only. Empty = deny none. An entry that is not a host name or address (a wildcard, a URL, a host with a port, an address range) is reported at start and ignored, since it would deny nothing. Environment only, like the two below: no KV override
- `AGENT_ALLOWED_PORTS` - Comma-separated TCP ports a customer endpoint may use. A URL without a port counts as 443 (80 for `ws://`). Empty = any port. An entry that is not a port from 1 to 65535 is reported at start and ignored, and a value left with no port allows 443 only, so that a typo does not allow every port
- `AGENT_DIAL_TIMEOUT_MS` - How long (ms) the WebSocket to the customer endpoint has to open, from the dial to the end of the handshake (default: 30000). On expiry the dial fails as for an unreachable endpoint. A value that is not a whole number above 0 is reported at start and the default used
- `AGENT_CHAT_MAX_LENGTH` - The longest text, in UTF-8 bytes, that an agent invited with chat may write to the room in one message (default: 4096; 1 to 65536). The provisioning API has its own limit (4096 by default) and refuses a longer text, so a higher value here lets nothing more through. A value that is not a whole number in the range is reported at start and the default used. Overridable from KV, as is the next one
- `AGENT_CHAT_MAX_PER_MINUTE` - How many chat messages an agent may write to the room in a minute, per session (default: 20; 1 to 600). The provisioning API has its own rate per agent (60 by default), so a higher value here is cut there
- `AGENT_ALLOW_PRIVATE_ENDPOINTS` - Dev/same-host opt-in that skips the private/internal-address SSRF denylist so the agent endpoint may be on localhost or an internal IP (default: false). Removes SSRF protection — never enable where untrusted callers can reach `/agent`
- `AGENT_ALLOW_ENDPOINT_PARAM` - Honor the dev-only `?endpoint=` query param instead of fetching the dial config from the provisioning API (default: false)
- `AGENT_PROVISIONING_ROUTING` - `direct` (default: `<url>/<route>`) or `haproxy`: the API sits behind a sharded deployment's HAProxy, reached through its signal-api host; the client puts the tenant before the base path and the room in `?room=`, spelled as jitsi-meet spells its own (decoded, lower-cased, form-encoded: HAProxy compares the bytes), which is what HAProxy picks the shard from; a breakout room's JID cannot be placed this way (warned, routed by its own id). A `404` saying the room is unknown then means the call reached a shard without it: logged with the path, a dial counts as the API being unavailable (the bridge retries) and a status report gives up at once (counted as given up; a meeting that has just ended on the right shard answers the same, so the count is approximate); a conference that cannot be routed at all fails the dial permanently, unreported
- `AGENT_PROVISIONING_URL` / `AGENT_PROVISIONING_TOKEN` / `AGENT_PROVISIONING_HOST` - Base URL of the provisioning API's internal routes (prosody's `/voice-agent`, or the JaaS gateway), its bearer, and an optional Host header. The gateway fetches each agent's dial config from `GET dial` by `conference` + `agentId` and reports the media leg to `POST status` (`active` on socket open, `failed` on a dial failure, an unusable dial config or a broken media contract, `ended` on the agent's `end`). For an agent invited with chat it also holds `GET chat` open and writes the agent's messages to `POST chat`. Unset = only the dev `?endpoint=` path can dial, and agents never advance past jicofo's `connecting`. A value that is not an http(s) URL is dropped with a warning (said again once the server listens) while `ENABLE_AGENT` is on, rather than failing the start
