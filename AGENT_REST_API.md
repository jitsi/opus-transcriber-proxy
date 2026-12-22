# Voice-Agent Provisioning REST API — v1.0 (frozen)

Status: **frozen, v1.0**. This is the control-plane contract for placing, removing, querying and
updating voice agents in a conference. It is the companion to the media contract
(`jitsi-agent-media` v1.0, see `AGENT_PROTOCOL.md`): REST provisions the agent; the media protocol
carries its audio.

> **Implementation homes.** The canonical implementation is Jitsi's prosody module
> `mod_voice_agent_component.lua` (OSS) plus, on JaaS, the API gateway that fronts it. This file is
> co-located with the media contract during the design phase; it moves next to the prosody module
> when the upstream PRs are prepared.

## Design principle: one contract, two deployments

The **request/response schemas, status codes and semantics are identical** on Jitsi OSS and on
JaaS. Only two things differ, and both are deployment concerns, not contract concerns:

| | **Jitsi OSS (self-hosted)** | **JaaS (8x8 cloud)** |
|---|---|---|
| Base URL | prosody component, e.g. `https://<host>/voice-agent/*` | API gateway, `https://api.jaas.8x8.vc/v1/voice-agent/*` |
| Auth token | operator-issued **ASAP JWT** | **tenant** JaaS JWT / API key (gateway mints the internal ASAP) |
| Tenancy | single (the deployment); `Host` selects the MUC domain | multi-tenant; the gateway enforces tenant↔room isolation |
| Endpoint allowlist / quotas | global operator config | per-tenant config |
| Webhook secret | operator config | per-tenant config |

**Portability guarantee:** customer code (and the Pipecat bot) targets the schema below. Moving a
bot between self-hosted Jitsi and JaaS is a base-URL + credential change, nothing more. This is the
same portability the media protocol gives the serializer, and it is a hard requirement — the feature
must work for OSS, not only JaaS.

## Versioning

- The contract is **v1**. On JaaS the version is in the path (`/v1/...`). On OSS the existing
  `/voice-agent/*` routes **are** v1 (their schema is frozen here).
- Additive fields (new optional request fields, new response fields, new webhook event types) are
  backward-compatible and stay within v1; **consumers MUST ignore unknown response/webhook fields**
  (same rule as the media protocol). A breaking change bumps to `/v2` (JaaS) / a new route prefix
  (OSS).

## Authentication

`Authorization: Bearer <token>` on every request. 401 = missing/invalid token; 403 = authenticated
but not authorized for the target room/tenant.

- **OSS** — the token is an **ASAP JWT** verified against the deployment's configured ASAP key
  server (`kid`→JWKS, `iss`/`aud`/`exp`), exactly as other Jitsi service components authenticate.
  The operator issues it to whatever backend calls the API. `Host` selects the MUC domain. The token's
  `room` and `sub` claims scope it the way a meeting token's do: `room` names the one room it may act on
  (`*` for every room), `sub` the tenant (`*` for every tenant); a request for another room is `403`. A
  `room` claim is required, a breakout room counts as its main room, and an event stream carries only the
  rooms the token may act on.
- **JaaS** — the token is a **tenant credential** (a JaaS JWT, or an API key exchanged for one).
  The gateway authenticates the tenant, authorizes that the target room belongs to the tenant, then
  calls the OSS route server-to-server with a **minted system ASAP token**. The tenant never sees
  the ASAP token. (See **JaaS gateway** below.)

A dev-only escape hatch exists for local rigs (`voice_agent_insecure_skip_auth`); it is never set in
production.

## Resource model

An **agent** is identified by `agentId`, always in the reserved `agent-` namespace (a bare id is
normalized to `agent-<id>` so it can never collide with a real 8-hex participant endpoint id). It is
scoped to one **conference** (room). Its synthetic audio source is `sourceName = <agentId>-a0`.

## Endpoints

Paths shown as `<base>` = `/v1/voice-agent` (JaaS) or `/voice-agent` (OSS).

### `POST <base>/invite`

Place an agent into a conference. The control plane records it, jicofo allocates the synthetic
colibri2 endpoint, and JVB dials the agent's media WebSocket (`jitsi-agent-media` v1).

Request:
```json
{
  "conference": "acme/room1",
  "displayName": "Support Bot",
  "agentId": "support",
  "endpoint": { "url": "wss://bot.example.com/ws", "authorization": "Bearer <secret>" },
  "customParameters": { "campaign": "42" },
  "callbackUrl": "https://app.example.com/jaas/agent-events",
  "mediaFormat": { "encoding": "audio/opus" },
  "fanIn": "dominant"
}
```

| field | type | req | notes |
|---|---|---|---|
| `conference` | string | yes | The room's name as in the meeting URL: `<room>`, or `<tenant>/<room>` on a multi-tenant deployment. Any case, plain (`Sales Standup`) or percent-encoded (`sales%20standup`). A room JID is accepted too, and is the only way to name a breakout room. Responses, webhooks and the agent's `info` always use the public name, spelled as the meeting URL does (lower-case, percent-encoded), never a JID. |
| `displayName` | string | yes | Roster name; length-bounded. |
| `agentId` | string | no | Suffix or full `agent-` id; charset/length-bounded; normalized to the namespace. **Idempotency key** (see below). Auto-generated if omitted. |
| `endpoint.url` | string | yes | Agent media WS; **`wss://` required** (prod), with no username or password in it (a secret goes in `endpoint.authorization`). A deployment may limit the hosts and ports its media relay dials (`AGENT_ALLOWED_HOSTS`, `AGENT_DENIED_HOSTS`, `AGENT_ALLOWED_PORTS`). Stays in the control plane; the media relay fetches it at dial time. |
| `endpoint.authorization` | string | no | Sent as the `Authorization` header on the media dial. Leaves the control plane only for that dial; never in room metadata, jicofo or the bridge. |
| `customParameters` | object(string→string) | no | Opaque; bounded, control chars rejected; echoed to the agent in the media `info`/`start` (`customParameters`). |
| `callbackUrl` | string | no | HTTPS webhook for this agent's lifecycle events (see **Webhooks**). |
| `mediaFormat.encoding` | string | no | Audio on the agent's media socket: `audio/l16` (PCM16 24 kHz, default) or `audio/opus` (relayed without transcoding; see the media contract's **Opus** section). Other `mediaFormat` fields are rejected in v1. |
| `fanIn` | string | no | Which participants' audio the agent hears: `mix` (one stream, the sum of the participants; needs `audio/l16`, and the default with it), `per-source` (every participant as its own stream; the default with `audio/opus`) or `dominant` (only the dominant speaker's, as the bridge ranks them). A control plane from before `mix` was the default gives `per-source` to an invite that names none. See the media contract's **Multi-speaker** section. |
| `mix` | object | no | Options of the `mix` fan-in, each optional: `{ "bufferMs": 60, "continuous": false, ... }` (the media contract's **Mix options** lists them). The control plane checks only the shape (a flat object of numbers, booleans and strings); the media relay checks the values when it dials, and reports the agent `failed` with the field's name if one is not usable. What is left out takes the deployment's value. With any other `fanIn` the shape is still checked (a `400` if it is wrong) and the options are then not kept. |
| `chat` | boolean | no | `true` gives the agent the room's public chat and lets it write to it, both on its media socket (the media contract's `chat` events, v1.3). A deployment turns chat on (`voice_agent_chat_enabled` on the component, off by default); where it is off, an invite with `chat: true` is a `400`. |

Response `200`:
```json
{ "agentId": "agent-support", "sourceName": "agent-support-a0" }
```

Errors: `400` (invalid displayName / agentId / customParameters / mediaFormat / fanIn / mix / chat, `fanIn: "mix"` with `audio/opus`, `chat: true` where chat is off, missing or non-`wss` endpoint),
`401`/`403`, `404` (room not found), `409` (per-room agent cap reached, `agentId` conflict, or end-to-end
encryption is on in the meeting: `{ "error": "End-to-end encryption is on in this meeting" }`; the agent's media goes
through the bridge, which cannot decrypt it).

**Idempotency:** a repeated `invite` with the same `agentId` in the same conference and identical
parameters returns `200` with the existing agent (no duplicate). Same `agentId` with different
parameters → `409`.

### `POST <base>/dismiss`

Remove an agent; expires the synthetic endpoint and closes the media leg.

Request: `{ "conference": "...", "agentId": "agent-support" }`
Response: `200` `{ "agentId": "agent-support" }`; `404` if unknown.

### `GET <base>/list?conference=<id>`

Response `200`:
```json
{ "agents": {
  "agent-support": { "displayName": "Support Bot", "sourceName": "agent-support-a0", "state": "active" }
} }
```
An agent invited with chat also has `"chat": true`.

### `GET <base>/get?conference=<id>&agentId=<id>`  *(v1 addition)*

Single-agent status. Response `200` the agent object (as in `list`); `404` if unknown.

## Agent lifecycle / state

`state` progresses: `provisioning` → `connecting` → `active` → `ended`, with `failed` on error.
Exposed by `list`/`get` and emitted as webhooks.

The transitions are reported through an **internal** route, `POST <base>/status`
`{ conference, agentId, state, reason?, code? }` (not part of the customer-facing surface; on JaaS the gateway
never exposes it), by the two components that can see them. jicofo reports `connecting` when the synthetic
endpoint allocation is submitted and `failed` when that allocation errors. The media relay (the opus proxy)
reports the media leg: `active` when the agent's socket opens, `failed` when the dial to the agent endpoint
fails (`endpoint refused: HTTP 401`, or `endpoint unreachable` with no further detail: what the relay's network
answered stays in the relay's log), and `ended` when the agent sends `end`.
A `failed` report from the relay also names the kind of failure in `code`, for a consumer to branch on while the
`reason` stays wording: `endpoint_unavailable` (the agent endpoint could not be reached: its host has no address, or the
dial failed), `invalid_config` (a dial config the relay cannot act on, see below) or `protocol_violation` (the agent
broke the media contract).
The code names the step at which the relay gave up, not every cause. `invalid_config` is a refusal made before any
dial: the dial config itself, a port outside the relay's port list, a host outside its allowlist, or an address its host
resolves to that the relay may not dial. `endpoint_unavailable` is
a host with no address, a host the deployment denies and every dial that did not open: a host that does not answer, an endpoint that answers the
handshake with an HTTP error (wrong credentials are a `401` or `403`, and nothing but the `reason`,
`endpoint refused: HTTP <status>`, tells them from a host that is down), and an address the relay may not dial that
shows only at connect time. The same private address is therefore `invalid_config` when the check before the dial finds
it and `endpoint_unavailable` when the connection does.
It finds the agent through the `conference` and `agentId` query parameters jicofo puts on the dial URL and
is configured with the API's base URL and bearer (`AGENT_PROVISIONING_URL`, `AGENT_PROVISIONING_TOKEN`). On a sharded deployment the base URL is on the environment's signal-api host (the `/voice-agent` path kept) and `AGENT_PROVISIONING_ROUTING=haproxy` puts the tenant before the path and the room in `?room=`, spelled as jitsi-meet spells its own (decoded, lower-cased, form-encoded), so HAProxy delivers each call to the shard holding the room; a `404` for the room then means the call reached a shard without it. A client library does the same (`routing: 'haproxy'` in `@jitsi/voice-agent-client`). Because jicofo cannot mint ASAP tokens, the status route also accepts a deployment shared
secret as the bearer (`voice_agent_status_secret` on the component / `jicofo.agent.status.token` on
jicofo); ASAP remains accepted, and the secret never authorizes the provisioning routes.

`failed` is terminal for that provisioning attempt: jicofo does not retry on its own, because every status
report is rebroadcast as room metadata and an automatic retry would loop. To retry, `invite` again with the
same `agentId`: a failed agent is replaced rather than treated as a duplicate, and a fresh `connecting` →
`active` sequence follows. Status reports are forward-only: a duplicate or a stale earlier state is
acknowledged with `200` and ignored, so each lifecycle webhook fires once. `failed` and `ended` rank alike, so
neither follows the other. A report for an agent that is already gone, such as a repeated `ended`, returns `404`,
which reporters take as done.

The dial config never travels through room metadata, jicofo or the bridge. The connect jicofo sends carries only
`conference` and `agentId`; when the bridge connects, the media relay fetches the agent's dial config from a second
**internal** route, `GET <base>/dial?conference=<id>&agentId=<id>` → `{ agentId, conference, endpoint, customParameters, mediaFormat, fanIn, mix, chat }` (`chat: true` only for an agent invited with it). A dial config the relay cannot act on (an unsupported `mediaFormat` or `fanIn`, a `mix` option it cannot use, a non-`wss` or private endpoint, an endpoint URL with credentials, a port or host the deployment does not dial) is reported as `failed` once, with the reason, and the bridge stops redialing; an answer that is not a dial config at all
(not JSON, no `endpoint.url`) counts as the API being unavailable, and the bridge retries (`404` once the agent is gone), authenticated like `status`. Its `conference` is the public room name, which the relay
passes to the agent in the media `info`; the internal identifiers on the dial URL never reach the agent. On JaaS the
gateway serves it from its own store.

For an agent invited with chat the relay uses two more **internal** routes. Both take only the relay's own shared
secret, the one it presents on `dial` (`voice_agent_dial_secret`, or the status secret while no dial secret is set):
ASAP is not accepted, so a provisioning token cannot write to a room as an agent.

- `GET <base>/chat?conference=<id>&agentId=<id>` is the agent's chat as a `text/event-stream`, which the relay holds
  open while the agent's media socket is open. It carries one `chat` event per message the agent may read, with the
  data `{ id?, text, from: { id, displayName? }, mentionsAgent, timestamp }`, a comment every 15 s as a keepalive, and
  an `end` event (`{ "reason": "replaced" | "agent_gone" }`) before the server closes a stream for good. Every
  message has an event id, and a stream reopened with `Last-Event-ID` within 30 s of a drop gets what it missed, the
  last 32 messages at most. An agent has one stream: a newer one ends the older with `replaced`. `404` for an
  unknown room or agent, `409` for an agent invited without chat and for one that is not connected (`failed` or
  `ended`), `503` when the deployment holds its limit of streams.
- `POST <base>/chat` with `{ conference, agentId, text, inReplyTo? }` writes the text to the room's public chat
  under the agent's display name and answers `200` `{ agentId, id }` with the new message's id. `400` for a text
  or an `inReplyTo` it does not take, `404`, `409` (chat is not on for the agent, the agent is not connected,
  end-to-end encryption is on in the meeting, or a participant has joined under the agent's id) and `429` above
  the deployment's rate (60 a minute per agent by default). It is not idempotent, so the relay sends each message
  once and does not retry.

## Webhooks *(v1 addition)*

When `callbackUrl` is set on `invite` (or a tenant/operator default is configured), the control
plane POSTs lifecycle events so the customer backend need not poll `list`.

```json
{ "event": "agent.connected", "agentId": "agent-support", "conference": "acme/room1",
  "sourceName": "agent-support-a0", "state": "active", "timestamp": "2026-09-25T14:00:00Z" }
```
Event types (v1): `agent.connected`, `agent.ended`, `agent.failed` (with a short `reason` such as `no bridge available`; bridge error detail stays in operator logs, and any internal address left in a reason is masked as `<internal>`). `agent.ended`
fires for **both** a REST `dismiss` and the media-protocol `end` event, so teardown is observable
regardless of who initiated it, and for each agent still in the meeting when it ends (`reason: room-destroyed`).
A failed agent already had its terminal event and gets no `agent.ended`, even when it is dismissed or the meeting ends.
`agent.failed` also carries `code` *(v1 addition)* when the reporter named the kind of failure:
`endpoint_unavailable`, `invalid_config` or `protocol_violation` from the media relay, none yet from jicofo. Branch
on the code, not on the wording of `reason`; more codes may follow, so treat one you do not know like a missing one.

- **Signing:** `X-Agent-Signature: sha256=<hmac>` over the raw body, keyed by the per-tenant
  (OSS: per-deployment) webhook secret, so the customer can verify authenticity.
- **Delivery:** at-least-once with bounded retries/backoff; consumers dedupe on `(agentId, event,
  timestamp)`. Non-2xx or timeout → retried; persistent failure is logged, never blocks the call.

## Event stream *(v1 addition)*

`GET <base>/events[?conference=<room>]` with `Accept: text/event-stream` is the pull alternative to webhooks: one
outbound connection from the customer backend, no public endpoint, no signing. Authenticated like the provisioning
routes. Without `conference` the stream covers every room the credential can see (on JaaS, the tenant).

Each event is one SSE message: `id: <opaque id>`, `event: agent.connected | agent.failed | agent.ended`, `data: <the
webhook payload above>`. A new stream first receives `event: snapshot` with
`{ "conference"?: "<room>", "agents": [ { "agentId", "conference", "displayName", "sourceName", "state" } ] }`, every
agent in scope with its current state, unless its `Last-Event-ID` header names an event still in the server's replay
buffer, in which case it receives the events it missed instead and no snapshot. A comment line (`: keepalive`) arrives
every 15 s. The server closes a stream after a configured age (OSS: `voice_agent_event_stream_max_age`, default 3600 s)
and the client reconnects with `Last-Event-ID`; too many open streams answer `503`. Clients ignore unknown event types.

Webhooks and the stream carry the same events from the same producer; a backend may use either or both. The reference
client, `@jitsi/voice-agent-client`, wraps the REST routes and this stream with reconnection and `Last-Event-ID`.

## Error model

JSON body `{ "error": "<message>" }` with the status codes above. Unknown fields in any response or
webhook MUST be ignored by clients.

## How a request flows through the system

```
invite  → control plane records the agent in room metadata (client-facing) and keeps the dial config
          (endpoint, customParameters) to itself
        → jicofo allocates a transport-less synthetic colibri2 endpoint + sends <connect conference, agentId>
        → JVB dials the opus proxy → the proxy fetches the dial config by id (GET dial) and dials
          endpoint.url speaking jitsi-agent-media v1 → the agent
dismiss / media `end`
        → jicofo expires the connect → JVB expires the endpoint → agent leg closes
        → webhook agent.ended
```

---

# JaaS API gateway + tenant auth

On JaaS the OSS component is **not** exposed directly. A gateway sits in front and adds everything
multi-tenant SaaS needs, while delegating the actual work to the same OSS routes above. OSS
deployments simply omit this layer.

## What the gateway is responsible for

1. **Tenant authentication.** Verify the caller's JaaS JWT (or exchange an API key for one). The
   token carries the tenant/customer id and entitlements; the gateway rejects tenants without the
   voice-agents feature (`403`).
2. **Authorization / tenant isolation.** Resolve the request's `conference` to a room and verify it
   belongs to the calling tenant. A tenant can never invite into, dismiss from, or list another
   tenant's rooms. This is the property OSS gets for free (single tenant) and the gateway must
   enforce explicitly.
3. **Room naming.** The component takes the public `<tenant>/<room>` form and resolves the internal
   room itself, so the gateway only checks that the tenant segment is the caller's (or prefixes it
   when the tenant sent a bare room name). The component also takes room JIDs, so the gateway must
   check a JID's `[tenant]` the same way, or refuse JIDs from tenants. Nothing it returns carries one.
4. **Mint the internal ASAP token.** The gateway calls the OSS route server-to-server with a system
   ASAP JWT signed by the internal key the component trusts. The tenant credential never reaches the
   component; the ASAP token never reaches the tenant.
5. **Per-tenant policy the OSS layer takes globally:**
   - **Endpoint allowlist (SSRF).** OSS has one global `AGENT_ALLOWED_HOSTS`; on JaaS this becomes
     **per-tenant** — a tenant may only dial its own registered agent hosts. The gateway validates
     `endpoint.url`'s host against the tenant's allowlist before forwarding (defense in depth on top
     of the component's own private-range denylist). The media relay's own limits stay global and
     apply to every tenant: `AGENT_DENIED_HOSTS` (a hosted deployment lists its own zones, which no
     tenant's allowlist can bring back), `AGENT_ALLOWED_PORTS` and `AGENT_DIAL_TIMEOUT_MS`.
   - **Quotas / rate limits.** Max concurrent agents per tenant and per room, invite rate limits.
     (OSS relies on the component's per-room cap only.)
   - **Webhook secret + callback allowlist.** Per-tenant signing secret; optional allowlist of
     permitted `callbackUrl` hosts.
6. **Webhook fan-out & billing.** The gateway is the natural place to sign/deliver webhooks and to
   meter agent-minutes for billing (it already sees connect/end lifecycle), rather than the
   component. OSS delivers webhooks straight from the component with the operator secret.

## Tenant auth token (JaaS)

A JaaS voice-agent call presents a JaaS JWT whose claims the gateway checks:

| claim | meaning |
|---|---|
| `iss` / `sub` | tenant / customer identity (maps to the JaaS AppID). |
| `aud` | JaaS API. |
| `room` | the room (or `*` for tenant-wide backends); must match the request `conference`. |
| `feature.voice-agents` (or an entitlement claim) | tenant is licensed for the feature; else `403`. |
| `exp` / `nbf` | short-lived. |

API keys are the long-lived credential a customer stores; the gateway exchanges a key for a
short-lived JWT (or verifies the key directly) and applies the same checks. The **customer's agent
endpoint secret** (`endpoint.authorization`) is unrelated to JaaS auth — it authenticates the media
dial from JVB to the customer's bot, and is carried opaquely.

## Request translation (JaaS → OSS)

```
Customer backend                Gateway                         Prosody component (OSS route)
  POST /v1/voice-agent/invite     verify tenant JWT               POST /voice-agent/invite
  Authorization: <tenant JWT>  →  authorize room↔tenant        →  Authorization: <system ASAP>
  { conference: "myroom", ... }   prefix/verify the tenant          { conference: "<tenant>/myroom", ... }
                                  check endpoint vs allowlist
                               ←  200 { agentId, sourceName }    ←  200 { agentId, sourceName }
```

The body is passed through essentially unchanged (after the tenant prefix and policy checks), so
the frozen schema is what both the tenant and the component see.

## OSS deployment (no gateway)

A self-hosted operator exposes the prosody component behind their own reverse proxy / network
policy and issues ASAP tokens to their backend. There is no tenant layer: the deployment *is* the
tenant. `AGENT_ALLOWED_HOSTS`, the per-room cap, and a single webhook secret are configured on the
component/env; the media relay also reads `AGENT_DENIED_HOSTS`, `AGENT_ALLOWED_PORTS` and
`AGENT_DIAL_TIMEOUT_MS` from its environment. Everything in the **Endpoints**, **Webhooks** and **Error model** sections works
identically; the operator simply owns the policy the JaaS gateway would otherwise apply per tenant.

## Conformance

The frozen request/response shapes are exercised by the prosody unit specs
(`tests/prosody/lua/mod_voice_agent_component_spec.lua`) for the OSS routes. Gateway behavior
(tenant isolation, room mapping, allowlist, webhook signing) is tested at the gateway layer against
this contract.
