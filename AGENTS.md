# Agent Guidelines

## Purpose

This repository contains **tinypaw**, a small but functional queue-backed agent
harness. It accepts prompts through an HTTPS gateway from its CLI or external
OpenAI-compatible clients, queues turns in BullMQ, processes them in a separate
worker, calls an OpenAI-compatible Responses API, and stores state in Redis.

The current implementation supports:

- hosted OpenAI;
- loopback OpenAI-compatible servers such as LM Studio;
- one-shot and interactive CLI input;
- Redis-backed sessions and event streams;
- session leases for per-session mutual exclusion;
- Redis-backed skills and JSON configuration;
- a bounded multi-step function-calling loop;
- typed Responses API streaming with incremental text output;
- SSE and persistent WebSocket provider transports;
- an authenticated HTTPS gateway with SSE model/job lifecycle streams;
- an OpenAI-compatible gateway surface with model discovery, non-streaming
  Responses JSON, and typed Responses SSE;
- built-in syntax, unit, and Redis integration checks.

This is still a minimal harness, not a general-purpose agent framework. Keep
changes small, explicit, and aligned with the existing service boundaries.

## Runtime Requirements

- Node.js 20 or newer.
- npm.
- Redis 8 is the documented development target.
- Docker Compose is optional but is the standard way to start Redis locally.
- The gateway requires a TLS certificate and matching private key. OpenSSL is
  optional and is used only by the documented development-certificate command.
- One model provider:
  - hosted OpenAI with an API key; or
  - an OpenAI-compatible server implementing at least `GET /v1/models` and
    streaming `/v1/responses` over SSE or WebSocket.

The project uses ES Modules (`"type": "module"`). Use `import`/`export`; do not
introduce CommonJS `require()`.

## Main Dependencies

- `bullmq` 5.x: queue and worker.
- `ioredis` 5.x: primary Redis client and BullMQ connections.
- `openai` 6.x: Responses API client and model listing.
- `ws` 8.x: Node 20-compatible Responses WebSocket transport.
- `dotenv` 16.x: `.env` loading.
- `node:test`: built-in test runner; no third-party test framework.

## Repository Map

```text
.
├── src/
│   ├── cli.js
│   ├── gateway-client.js
│   ├── gateway.js
│   ├── openai-client.js
│   ├── openai-websocket.js
│   ├── agent/
│   │   └── loop.js
│   ├── queue/
│   │   ├── connection.js
│   │   ├── agent-queue.js
│   │   ├── agent-worker.js
│   │   └── job-stream.js
│   ├── redis/
│   │   ├── client.js
│   │   └── functions.js
│   └── services/
│       ├── config-service.js
│       ├── sandbox-service.js
│       ├── session-service.js
│       └── skill-service.js
├── test/
│   ├── gateway.test.js
│   ├── gateway-client.test.js
│   ├── job-stream.test.js
│   ├── openai-client.test.js
│   ├── openai-stream.test.js
│   ├── openai-websocket.test.js
│   ├── redis-functions.test.js
│   └── redis-services.test.js
├── .env.example
├── .env.production.example
├── .dockerignore
├── Dockerfile
├── compose.prod.yml
├── docker-compose.yml
├── package.json
└── README.md
```

### Module Responsibilities

| Module | Responsibility |
| --- | --- |
| `src/cli.js` | Thin CLI parsing, interactive input, remote command output, and exit codes. |
| `src/gateway-client.js` | Node HTTPS client configuration, Bearer authentication, streamed text-delta/result parsing, JSON APIs, and TLS trust. |
| `src/gateway.js` | HTTPS termination, authenticated native and OpenAI-compatible APIs, scoped SSE authorization, BullMQ model-event polling, response adaptation, and gateway shutdown. |
| `src/openai-client.js` | Provider URL normalization, transport selection, client/model discovery, typed Responses stream consumption, and completed-response reconstruction. |
| `src/openai-websocket.js` | Persistent Responses WebSocket connection, `response.create` framing, sequential event streams, timeouts, and socket shutdown. |
| `src/agent/loop.js` | Per-turn limits, model/tool loop, built-in tool dispatch, and agent event recording. |
| `src/queue/connection.js` | Dedicated ioredis connection and queue name for BullMQ. |
| `src/queue/agent-queue.js` | Queue construction, turn enqueueing, polling, result extraction, and queue shutdown. |
| `src/queue/agent-worker.js` | Job processing, session creation, lease ownership, turn lifecycle events, and graceful shutdown. |
| `src/queue/job-stream.js` | Normalized Responses event publication through ordered BullMQ job progress and gateway replay filtering. |
| `src/redis/client.js` | Lazily connected application Redis client and shutdown logic. |
| `src/redis/functions.js` | Redis Function library and atomic operations for sessions, leases, events, and sandbox counters. |
| `src/services/session-service.js` | Session CRUD-like operations, event reads, listing, and lease API. |
| `src/services/sandbox-service.js` | Atomic step/tool/byte budget accounting. |
| `src/services/config-service.js` | JSON configuration namespace reads and writes. |
| `src/services/skill-service.js` | Skill reads, writes, and listing. |
## Process Model

The CLI, gateway, and worker are separate processes.

```text
CLI/OpenAI client <── HTTPS/SSE ──> Gateway process
                                      ├─ session/skill services ──> Redis
                                      └─ Queue.add("turn", jobData)
                                                   └─ Redis/BullMQ
                                                        └─ Worker process
                                                             ├─ ensure session
                                                             ├─ acquire lease
                                                             ├─ run agent loop
                                                             ├─ append events
                                                             └─ release lease
```

`chat` and `run` do not execute the model directly. The CLI requires the HTTPS
gateway and never connects to Redis, BullMQ, or the model provider.

## End-to-End Turn Flow

1. The CLI sends `POST /v1/turns` with the prompt and optional session ID.
2. The gateway creates `turnId` and a session ID when one was not supplied.
3. The gateway enqueues a BullMQ job named `turn`.
4. The CLI opens the returned scoped SSE URL; by default the gateway polls the
   job every 250 ms until it completes, fails, or disappears, while the client
   enforces `JOB_TIMEOUT_MS`.
5. The worker ensures the session exists.
6. The worker acquires a 300-second session lease.
7. It appends `turn.started`.
8. `runAgentLoop` loads defaults and the optional Redis `default`
   configuration namespace.
9. The loop resolves the model, consumes one step and input bytes, then calls
   the Responses API through HTTP/SSE or a persistent WebSocket.
10. The worker normalizes `response.created`, `response.output_text.delta`,
    and `response.completed` into ordered BullMQ job progress.
11. The gateway polls that progress and replays unseen events over its SSE
    connection; the CLI prints text deltas immediately.
12. The loop reconstructs the completed response and records `llm.response`.
13. If the response contains no function calls, its completed output text
    becomes the job result.
14. If function calls exist, the loop accounts for them, dispatches allowed
    tools, records tool events, and sends `function_call_output` items in a
    follow-up request using `previous_response_id`.
15. The worker appends `turn.completed` or `turn.failed`.
16. The worker releases the lease in `finally`.
17. BullMQ stores the return value; the gateway emits it in `completed` and
    the CLI prints it.

## Queue Contract

Jobs are added with the name `turn` and this data shape:

```js
{
  turnId: "uuid",
  sessionId: "sess_uuid-or-user-value",
  input: "user prompt or Responses API input array",
  instructions: "optional string or null"
}
```

Native `/v1/turns` jobs use a string `input` and omit `instructions`.
OpenAI-compatible `/v1/responses` jobs may use a string or non-empty input
array and carry the request's optional `instructions` override.

Queue behavior:

- queue name: `QUEUE_NAME`, default `agent`;
- attempts: `MAX_RETRIES`, default `1`;
- no retry backoff is configured;
- the latest 100 completed jobs are retained;
- the latest 100 failed jobs are retained;
- supported model events are stored in ordered `job.progress.events`;
- the gateway polls rather than using `QueueEvents`;
- the gateway emits unseen progress as `response.created`,
  `response.output_text.delta`, and `response.completed`;
- the gateway reads successful output from `job.returnvalue` and emits SSE;
- a client timeout or disconnect does not cancel a still-running BullMQ job.

## HTTPS Gateway Contract

`src/gateway.js` exposes:

```text
GET  /health
GET  /v1/models
GET  /v1/models/<model>
POST /v1/responses
POST /v1/turns
GET  /v1/turns/<jobId>/events
GET  /v1/sessions
GET  /v1/sessions/<sessionId>
GET  /v1/skills
GET  /v1/skills/<name>
PUT  /v1/skills/<name>
```

The OpenAI-compatible endpoints require the main Bearer token.
`GET /v1/models` exposes one virtual model ID, controlled by
`GATEWAY_OPENAI_MODEL` and defaulting to `tinypaw`. This alias identifies the
tinypaw agent; it is separate from the provider model chosen by `OPENAI_MODEL`
or Redis configuration.

`POST /v1/responses` accepts only `model`, `input`, `instructions`, and
`stream`. The model must equal the configured virtual ID. `input` must be a
non-empty string or non-empty Responses input array; `instructions` may be a
string or `null`; `stream` may be a boolean. Unsupported parameters return an
OpenAI-shaped `unsupported_parameter` error.

Non-streaming requests wait for the BullMQ job and return a completed
Responses API object. Streaming requests return `text/event-stream` and
synthesize one agent-level sequence:

```text
response.created
response.in_progress
response.output_item.added
response.content_part.added
response.output_text.delta
response.output_text.done
response.content_part.done
response.output_item.done
response.completed
```

Every event includes `type` and a monotonically increasing `sequence_number`.
Each compatibility request creates a new session. Internal multi-step model
and tool activity remains one external response; only text deltas are replayed
from BullMQ progress. Client tools, `previous_response_id`, background mode,
structured output controls, and other Responses parameters are currently
rejected rather than ignored.

`POST /v1/turns` requires `Authorization: Bearer <GATEWAY_API_TOKEN>` and a
JSON body:

```json
{
  "input": "required non-empty prompt",
  "sessionId": "optional-session-id"
}
```

It enqueues the `turn` job contract described above and responds with HTTP 202:

```json
{
  "jobId": "bullmq-job-id",
  "turnId": "uuid",
  "sessionId": "provided-or-generated",
  "eventsUrl": "/v1/turns/<jobId>/events?token=<job-scoped-token>"
}
```

The SSE endpoint accepts either the main Bearer token or the scoped HMAC token
from `eventsUrl`. Streams use `text/event-stream`, send comment heartbeats,
emit `state` when the BullMQ state changes, replay normalized model events from
BullMQ progress, then emit turn-level `completed`, `failed`, or `error` and
close. A model-level `response.completed` is not terminal for the turn because
the agent may still execute tools and start another model step. Scoped tokens
are derived from the API token and job ID; they do not authorize other jobs or
turn submission.

All session and skill endpoints require the main Bearer token. Session
endpoints expose the same list and 50-event detail views as `sessionService`.
Skill writes accept `{ "content": "non-empty string" }`.

`GET /health` is unauthenticated for the container healthcheck and waits for
the BullMQ queue connection. The gateway does not call the model provider
directly.

The BullMQ connection must use `maxRetriesPerRequest: null`. Do not replace it
with the application Redis client without preserving this setting.

## Session Model

### Session Hash

Key:

```text
harness:session:<sessionId>
```

Fields are Redis strings:

```text
id
status        # currently always "created"
version       # incremented for every appended event after session.created
createdAt     # epoch milliseconds
updatedAt     # epoch milliseconds
```

### Session Event Stream

Key:

```text
harness:session:<sessionId>:events
```

Each stream entry contains:

```text
type
data          # JSON string
```

Known event types:

| Event | Important data |
| --- | --- |
| `session.created` | `{}` |
| `turn.started` | `turnId`, `input` |
| `llm.response` | `turnId`, `responseId`, `step`, `output`, `toolCalls` |
| `tool.call` | `turnId`, `callId`, `name`, `args` |
| `tool.result` | `turnId`, `callId`, `name`, `result` |
| `turn.completed` | `turnId`, `result` |
| `turn.failed` | `turnId`, `error` |

`sessionService.get()` returns at most 50 events by default. It reads newest
events from Redis and reverses them into chronological order.

### Session Lease

Key:

```text
harness:session:<sessionId>:lease
```

The value is a random UUID token. Acquisition uses `SET ... EX ... NX`;
release uses token comparison inside a Redis Function. The default lease is
300 seconds.

Two concurrently processed jobs for the same session do not queue behind each
other at the lease layer. One can fail with `SESSION_LOCKED`. With the default
single attempt, that failure is final.

### Session TTL

The session hash and event stream use `SESSION_TTL_SECONDS`, default 604800
seconds (7 days). Creation and every appended event refresh both TTLs. The
lease has its own short expiry.

## Important Session Limitation

A session currently persists events but does not rebuild model conversation
history across separate jobs. Reusing `--session` provides:

- the same event stream;
- per-session mutual exclusion;
- a stable inspection identifier.

It does **not** send earlier user/assistant messages into a new model turn.
`previous_response_id` is used only inside one `runAgentLoop` invocation while
resolving tool calls. Do not describe the current `chat --session` behavior as
full conversational memory.

## Agent Loop

Default agent configuration:

```js
{
  maxSteps: Number(process.env.MAX_AGENT_STEPS || 6),
  maxToolCalls: Number(process.env.MAX_TOOL_CALLS || 8),
  maxBytes: Number(process.env.MAX_AGENT_BYTES || 32768),
  model: process.env.OPENAI_MODEL || null,
  instructions: "You are a helpful assistant."
}
```

If `harness:config:default` exists, its parsed JSON is spread over these
defaults. Redis values therefore override environment-backed defaults.
An `instructions` value supplied through the compatibility endpoint overrides
the resulting configured instructions for that turn only.

Supported override fields are currently:

```json
{
  "model": "model-id",
  "instructions": "system instructions",
  "maxSteps": 6,
  "maxToolCalls": 8,
  "maxBytes": 32768
}
```

There is no schema validation. Invalid types, `null`, zero, negative values, or
unknown fields can produce surprising behavior. Validate new configuration
inputs before exposing a config-writing CLI.

### Budget Accounting

Sandbox key:

```text
harness:sandbox:<turnId>
```

Counters:

```text
steps
toolCalls
bytes
```

Accounting rules:

- one step is consumed before each Responses API call;
- request input bytes are measured with
  `Buffer.byteLength(JSON.stringify(responseInput))`;
- all function calls in a response are added before tool execution;
- serialized `function_call_output` bytes are added before the follow-up;
- rejected increments are rolled back atomically;
- the sandbox TTL is refreshed on successful consumption.

Exceeding any limit throws `AGENT_LIMIT_EXCEEDED`. If the `for` loop itself
finishes without a final text response, it throws
`MAX_AGENT_STEPS_EXCEEDED`.

## Built-in Model Tools

Tool schemas use strict JSON Schema with `additionalProperties: false`.

### `load_skill`

Input:

```json
{ "name": "exact-skill-name" }
```

Result:

- serialized skill hash when found;
- `SKILL_NOT_FOUND` otherwise.

### `load_config`

Input:

```json
{ "namespace": "config-namespace" }
```

Result:

- serialized JSON configuration when found;
- `CONFIG_NOT_FOUND` otherwise.

Other tool names return `TOOL_NOT_ALLOWED`. Invalid JSON arguments return
`INVALID_TOOL_ARGUMENTS`.

When adding a tool:

1. add its strict Responses API schema to `tools`;
2. add explicit dispatch logic to `loadTool`;
3. keep the allowlist closed by default;
4. account for result size;
5. record both call and result events;
6. add tests for success, missing data, invalid arguments, and limits.

## Skill Storage

Key:

```text
harness:skill:<name>
```

Hash fields:

```text
name
content
updatedAt     # epoch milliseconds as a string
```

`skillService.listSkills()` uses cursor-based `SCAN`, not `KEYS`, and sorts
names lexicographically. Skills do not currently expire.

CLI operations:

```sh
npm start -- skill list
npm start -- skill get <name>
npm start -- skill put <name> "<content>"
```

If content is omitted from `skill put`, the CLI prompts interactively.

## Configuration Storage

Key:

```text
harness:config:<namespace>
```

The value is a JSON string. `configService.get()` returns `null` for a missing
key and throws `INVALID_CONFIG:<namespace>` for malformed JSON.

Configurations do not expire. There is currently no config CLI command.
Configuration writes are available only through `configService.set()` or
server-side direct Redis operations.

## Provider Configuration

Provider configuration comes from process environment variables loaded through
`dotenv/config`. The application does not read `local.json`.

`OPENAI_TRANSPORT` selects `sse` (default) or `websocket`. In WebSocket mode,
the worker opens one provider socket per agent-loop invocation and reuses it
for sequential tool continuations. The gateway and CLI still communicate over
HTTPS/SSE; this setting affects only worker-to-provider traffic.

### Base URL Normalization

`normalizeOpenAIBaseURL()`:

- returns `undefined` for an empty value, allowing the OpenAI SDK default;
- validates values with the standard `URL` class;
- removes trailing slashes;
- appends `/v1` only when the URL has no path;
- preserves a caller-supplied non-root path.

Examples:

```text
http://127.0.0.1:1234    -> http://127.0.0.1:1234/v1
http://localhost:1234/   -> http://localhost:1234/v1
http://localhost:1234/v1/ -> http://localhost:1234/v1
```

### Local Provider Detection

Only these hostnames are treated as local:

```text
127.0.0.1
localhost
::1
host.docker.internal
```

Local behavior:

- `OPENAI_API_KEY` is optional;
- the SDK receives a placeholder key when none is configured;
- SDK retries are disabled;
- default timeout is 30000 ms when `OPENAI_TIMEOUT_MS` is empty;
- an empty model triggers `GET /v1/models`;
- the first returned model ID is selected.

Because the first `/v1/models` item may not always be a generation model, set
`OPENAI_MODEL` explicitly when the server exposes embeddings or multiple model
types.

Hosted/non-loopback behavior:

- an API key is required;
- SDK retries default to 2;
- default timeout is 120000 ms;
- an empty model resolves to `gpt-5.6-luna`.

The OpenAI SDK client is a module singleton. Environment changes made after its
first use do not rebuild the client. Restart the worker after editing provider
settings.

### Responses API Requirements

For the default `sse` transport, the provider must support:

- `POST /v1/responses` with `stream: true`;
- typed `response.created`, `response.output_text.delta`, and
  `response.completed` SSE events;
- a complete response with `response.output` inside
  `response.completed.response`;
- function call output items;
- `previous_response_id` for tool-call continuation;
- strict function tools for the built-in tool loop.

For `OPENAI_TRANSPORT=websocket`, the provider must instead accept a persistent
WebSocket at the endpoint derived from `OPENAI_BASE_URL`, or at the full
`OPENAI_WEBSOCKET_URL` override. Each request is a `response.create` client
event. `stream` and `background` are not sent. Only one response is in flight
on a socket, and tool continuations reuse it with `previous_response_id` and
incremental `function_call_output` input.

The client derives `response.output_text` from the completed response content,
falling back to accumulated deltas. Failed, incomplete, malformed, or
unterminated streams become `OPENAI_REQUEST_FAILED`.

Requests currently use `store: true`; SSE requests also use `stream: true`,
while streaming is implicit over WebSocket. For hosted providers this can have
data retention implications. Treat any future change to
persistence, Zero Data Retention, or manual history replay as a deliberate API
design change.

## Environment Variable Reference

| Variable | Effective default | Notes |
| --- | --- | --- |
| `OPENAI_API_KEY` | none | Required for hosted and non-loopback endpoints; optional for loopback. |
| `OPENAI_BASE_URL` | OpenAI SDK default | Set to an OpenAI-compatible endpoint. |
| `OPENAI_MODEL` | provider-dependent | Hosted: `gpt-5.6-luna`; local: first `/v1/models` ID. |
| `OPENAI_TRANSPORT` | `sse` | Provider transport: `sse` or `websocket`. |
| `OPENAI_WEBSOCKET_URL` | derived | Optional full `ws://` or `wss://` endpoint override. |
| `OPENAI_TIMEOUT_MS` | hosted `120000`, local `30000` | Request timeout in milliseconds. |
| `REDIS_HOST` | `localhost` | Used by both application and BullMQ clients. |
| `REDIS_PORT` | `6379` | Parsed as a number. |
| `REDIS_PASSWORD` | none | Empty string becomes `undefined`. |
| `REDIS_CONNECT_TIMEOUT_MS` | `3000` | Application Redis client only. |
| `QUEUE_NAME` | `agent` | Must match between gateway and worker. |
| `MAX_RETRIES` | `1` | BullMQ job attempts, not retries after CLI timeout. |
| `WORKER_CONCURRENCY` | `1` | Worker concurrency. |
| `JOB_TIMEOUT_MS` | `120000` | CLI terminal-SSE wait deadline. |
| `MAX_AGENT_STEPS` | `6` | Responses calls per turn. |
| `MAX_TOOL_CALLS` | `8` | Function calls per turn. |
| `MAX_AGENT_BYTES` | `32768` | Accounted request/tool-output bytes per turn. |
| `SESSION_TTL_SECONDS` | `604800` | Session, event, and sandbox TTL. |
| `GATEWAY_URL` | `https://localhost:8443` | CLI gateway base URL; HTTPS is required. |
| `GATEWAY_API_TOKEN` | none | Bearer token used by direct gateway/CLI processes. |
| `GATEWAY_API_TOKEN_FILE` | none | Bearer-token file; used by the gateway, production Docker secrets, and CLI. |
| `GATEWAY_CA_CERT_FILE` | none | Additional PEM CA certificate for the CLI. |
| `GATEWAY_CONNECT_TIMEOUT_MS` | `3000` | CLI HTTPS connection timeout. |
| `GATEWAY_HOST` | `0.0.0.0` | HTTPS listen address. |
| `GATEWAY_PORT` | `8443` | HTTPS listen port. |
| `GATEWAY_TLS_CERT_FILE` | none | Required PEM certificate chain. |
| `GATEWAY_TLS_KEY_FILE` | none | Required PEM private key. |
| `GATEWAY_MAX_BODY_BYTES` | `65536` | Maximum JSON body size. |
| `GATEWAY_POLL_INTERVAL_MS` | `250` | SSE BullMQ polling interval. |
| `GATEWAY_HEARTBEAT_MS` | `15000` | SSE heartbeat interval. |
| `GATEWAY_OPENAI_MODEL` | `tinypaw` | Virtual model ID exposed to OpenAI-compatible gateway clients. |
| `GATEWAY_BIND_ADDRESS` | `0.0.0.0` | Production Compose host bind address. |
| `GATEWAY_HTTPS_PORT` | `8443` | Production Compose published HTTPS port. |
| `GATEWAY_INTERNAL_URL` | `https://gateway:8443` | Gateway URL used by the production CLI container; hostname must match TLS. |
| `APP_IMAGE` | `tinypaw:latest` | Production Compose image tag shared by worker, gateway, and CLI. |
| `REDIS_VOLUME_NAME` | `tinypaw-redis-data` | Production Compose named volume for Redis persistence. |

Keep `.env.example` synchronized whenever adding, removing, or renaming an
environment variable. Keep `.env.production.example` synchronized with
production Compose interpolation and container-specific provider examples.

## Production Containers

`Dockerfile` builds the shared worker/gateway/CLI image:

- build and runtime base: `node:22-alpine`;
- dependencies installed with `npm ci --omit=dev`;
- only package manifests, production dependencies, and `src/` enter the final
  image;
- files are owned by the built-in `node` user;
- runtime user is non-root;
- default command prints CLI help.

`compose.prod.yml` defines:

### `redis`

- `redis:8-alpine`;
- no published host port;
- password required through `REDIS_PASSWORD`;
- AOF enabled with `appendfsync everysec`;
- named volume mounted at `/data`;
- healthcheck authenticates through `REDISCLI_AUTH`;
- only attached to the internal `backend` network;
- rotating `json-file` logs.

### `worker`

- built from the production image;
- runs `node src/queue/agent-worker.js`;
- starts after Redis is healthy;
- restart policy `unless-stopped`;
- two-minute graceful shutdown window for in-flight jobs;
- read-only root filesystem and a small `/tmp` tmpfs;
- non-root image user, all Linux capabilities dropped, and
  `no-new-privileges`;
- attached to `backend` for Redis and `egress` for provider access;
- maps `host.docker.internal` to `host-gateway` for Linux compatibility.

### `gateway`

- uses the shared production image and runs `node src/gateway.js`;
- publishes container port 8443 through `GATEWAY_HTTPS_PORT`;
- reads its API token, TLS certificate, and TLS private key from explicitly
  granted Docker secrets;
- requires TLS 1.2 or newer;
- exposes unauthenticated `/health` and authenticated turn/SSE endpoints;
- uses `backend` for Redis and a separate `ingress` network for the published
  HTTPS port;
- does not join the provider `egress` network;
- inherits the read-only filesystem, non-root user, dropped capabilities,
  `no-new-privileges`, and rotating logs.

### `cli`

- uses the same image and security settings;
- assigned to the `tools` profile so it does not stay running during normal
  `up`;
- depends on the gateway healthcheck and joins only the `ingress` network;
- receives only the gateway token/certificate secrets and no Redis password
  or model-provider credentials;
- uses `GATEWAY_INTERNAL_URL`, whose hostname must match the certificate;
- uses `node src/cli.js` as its entrypoint;
- intended for `docker compose ... run --rm cli <command>`;
- has TTY/stdin enabled for interactive `chat` and `skill put`.

Production commands require `--env-file .env.production -f compose.prod.yml`.
`docker compose down` preserves the named Redis volume; `down --volumes`
deletes persisted data.

Inside a container, a model server on the Docker host is addressed as
`http://host.docker.internal:1234`, not `127.0.0.1`. This hostname is treated
as local by `isLocalOpenAIBaseURL()`.

## Redis Clients

There are two Redis connection roles:

1. `src/redis/client.js`:
   - shared by application services;
   - lazy connection;
   - `maxRetriesPerRequest: 1`;
   - explicit 3-second default connect timeout;
   - `closeRedis()` quits ready connections and disconnects partial ones.
2. `src/queue/connection.js`:
   - dedicated to BullMQ;
   - eager connection behavior;
   - `maxRetriesPerRequest: null`, required by BullMQ workers.

Both attach empty `error` listeners so ioredis connection events do not become
unhandled process errors. Operation promises still reject and must be awaited.

Do not treat Redis methods as synchronous. Every `get`, `set`, `hgetall`,
`scan`, `call`, pipeline execution, and queue operation must be awaited or
returned.

## Redis Function Rules

Atomic state transitions live in the `tinypaw` Lua function library defined in
`src/redis/functions.js`.

Current functions:

- `SESSION_CREATE`;
- `SESSION_APPEND_EVENT`;
- `SESSION_ACQUIRE_LEASE`;
- `SESSION_RELEASE_LEASE`;
- `SANDBOX_CONSUME`.

`executeRedisFunction()` loads the complete library with
`FUNCTION LOAD REPLACE` once per application client and invokes named
functions with `FCALL`. If Redis reports that a function is missing, the
helper reloads the library and retries the call once. Redis persists function
libraries through its configured RDB/AOF persistence rather than as ordinary
application keys.

When modifying functions:

- preserve exact key and argument ordering with the service wrapper;
- pass every accessed Redis key explicitly in the `FCALL` key list;
- convert numeric arguments using `tonumber`;
- preserve atomic rollback of rejected sandbox increments;
- refresh TTLs consistently;
- map function sentinel strings to stable JavaScript errors;
- add or update integration tests against real Redis.

## Commands

### Setup

```sh
npm install
cp .env.example .env
docker compose up -d redis
```

### Production

```sh
cp .env.production.example .env.production
docker compose --env-file .env.production -f compose.prod.yml up -d --build
docker compose --env-file .env.production -f compose.prod.yml run --rm cli doctor
docker compose --env-file .env.production -f compose.prod.yml logs -f worker
docker compose --env-file .env.production -f compose.prod.yml logs -f gateway
docker compose --env-file .env.production -f compose.prod.yml down
```

### Runtime

```sh
npm run worker
npm run gateway
npm start -- doctor
npm start -- run "<prompt>" [--session <id>]
npm start -- chat [--session <id>]
npm start -- session list
npm start -- session show <id>
npm start -- skill list
npm start -- skill get <name>
npm start -- skill put <name> ["<content>"]
```

### Development and Validation

```sh
npm run dev
npm run check
npm test
```

`npm run dev` starts the CLI under the Node inspector. It does not start a
worker or gateway.

## CLI Behavior and Exit Codes

- no command, `help`, `--help`, and `-h` print usage;
- unknown commands set a non-zero exit code;
- `run` requires a non-empty prompt;
- an empty line exits `chat`;
- per-turn errors inside `chat` are printed and the interactive loop continues;
- `doctor` sets a non-zero exit code for gateway TLS/readiness failures or a
  missing gateway API token;
- `doctor` verifies the gateway queue connection through `/health`, but does
  not verify that a worker is consuming jobs;
- `doctor` does not submit a test inference;
- `session show` prints JSON;
- `session list` prints a table sorted by `updatedAt` descending.

## Error Vocabulary

Keep stable error messages unless deliberately changing the CLI/API contract.

### CLI and Queue

```text
VALUE_REQUIRED:<option>
PROMPT_REQUIRED
JOB_NOT_FOUND
JOB_FAILED
JOB_TIMEOUT:<jobId>
UNKNOWN_COMMAND:<command>
```

### Gateway

```text
UNAUTHORIZED
PROMPT_REQUIRED
SESSION_ID_INVALID
INVALID_JSON
REQUEST_TOO_LARGE
JOB_NOT_FOUND
NOT_FOUND
INTERNAL_ERROR
GATEWAY_API_TOKEN_REQUIRED
GATEWAY_TLS_FILES_REQUIRED
GATEWAY_OPENAI_MODEL_INVALID
GATEWAY_URL_INVALID
GATEWAY_HTTPS_REQUIRED
GATEWAY_CA_CERT_INVALID
GATEWAY_API_TOKEN_FILE_READ_FAILED:<path>
GATEWAY_CA_CERT_READ_FAILED:<path>
GATEWAY_CONNECT_TIMEOUT
GATEWAY_CLIENT_FAILED
GATEWAY_HEALTH_FAILED
GATEWAY_UNHEALTHY
GATEWAY_TURN_SUBMIT_FAILED
GATEWAY_SSE_REQUEST_FAILED
GATEWAY_EVENTS_URL_INVALID
GATEWAY_SSE_CONTENT_TYPE_INVALID
GATEWAY_SSE_INVALID_EVENT
GATEWAY_SSE_READ_FAILED
GATEWAY_STREAM_ENDED
GATEWAY_SESSION_LIST_FAILED
GATEWAY_SESSION_GET_FAILED
GATEWAY_SKILL_LIST_FAILED
GATEWAY_SKILL_GET_FAILED
GATEWAY_SKILL_PUT_FAILED
```

OpenAI-compatible endpoints use OpenAI-shaped error objects. Stable error
codes currently include:

```text
invalid_api_key
missing_required_parameter
invalid_value
invalid_type
invalid_json
request_too_large
unsupported_parameter
model_not_found
response_not_found
response_failed
internal_error
```

### Session and Limits

```text
SESSION_ALREADY_EXISTS
SESSION_NOT_FOUND
SESSION_LOCKED
AGENT_LIMIT_EXCEEDED
MAX_AGENT_STEPS_EXCEEDED
```

Lease release can return:

```text
RELEASED
ERROR_INVALID_TOKEN
```

### Provider

```text
OPENAI_BASE_URL_INVALID
OPENAI_TRANSPORT_INVALID
OPENAI_WEBSOCKET_URL_INVALID
OPENAI_API_KEY_MISSING
OPENAI_MODELS_REQUEST_FAILED: <message>
LOCAL_OPENAI_MODEL_NOT_FOUND
OPENAI_REQUEST_FAILED: <message>
OPENAI_EMPTY_RESPONSE
```

### Skills, Tools, and Config

```text
SKILL_NOT_FOUND
SKILL_CONTENT_REQUIRED
CONFIG_NOT_FOUND
INVALID_CONFIG:<namespace>
INVALID_TOOL_ARGUMENTS
TOOL_NOT_ALLOWED
```

Some strings are thrown errors; others are tool result payloads. Preserve that
distinction when changing behavior.

## Testing

### Static Checks

`npm run check` currently runs `node --check` on:

- `src/cli.js`;
- `src/gateway-client.js`;
- `src/gateway.js`;
- `src/agent/loop.js`;
- `src/openai-client.js`;
- `src/openai-websocket.js`;
- `src/queue/agent-worker.js`;
- `src/queue/job-stream.js`;
- `src/redis/functions.js`;
- `src/services/session-service.js`;
- `src/services/sandbox-service.js`.

This script does not cover every JavaScript file. If changing other modules,
also run `node --check <changed-file>` or expand the check script.

### Unit Tests

`test/openai-client.test.js` verifies:

- origin-only base URL normalization;
- trailing slash handling;
- loopback detection;
- invalid URL rejection;
- invalid provider-transport rejection;
- completed response reconstruction from typed stream events;
- failed and unterminated stream rejection.

`test/openai-stream.test.js` runs a loopback OpenAI-compatible SSE server and
verifies `stream: true`, delta delivery, and completed-response reconstruction.

`test/openai-websocket.test.js` runs a loopback Responses WebSocket server and
verifies endpoint derivation, Bearer authentication, `response.create`
framing, omission of `stream`/`background`, delta delivery, and reuse of one
socket for `previous_response_id` tool continuation.

`test/gateway.test.js` uses a loopback HTTP server and a mock queue to verify:

- unauthenticated readiness;
- required Bearer authentication for submission;
- model discovery and OpenAI-shaped authentication/validation errors;
- non-streaming Responses API consumption through the official OpenAI SDK;
- typed streaming Responses API consumption through the official OpenAI SDK;
- request body size enforcement;
- turn enqueueing and scoped SSE URL generation;
- `state`, normalized Responses, and turn-level terminal event framing;
- invalid scoped-token rejection and missing-job handling;
- authenticated session reads and skill reads/writes.

`test/gateway-client.test.js` verifies:

- HTTPS-only URL validation and timeout configuration;
- Bearer token normalization;
- cross-origin SSE URL rejection before authorization;
- completed, failed, and malformed terminal SSE events;
- `response.output_text.delta` decoding.

`test/job-stream.test.js` verifies supported event filtering, ordering, and
unseen-progress replay.

`test/redis-functions.test.js` verifies:

- one-time library loading per application client;
- `FCALL` key and argument ordering;
- one-time recovery when Redis reports a missing function;
- rejection of unknown function names before a Redis command is sent.

### Redis Integration Tests

`test/redis-services.test.js` requires Redis and verifies:

- installation of the `tinypaw` Redis Function library;
- session creation and events;
- lease acquisition, conflict, and release;
- sandbox counter rollback after a rejected increment;
- skill round trips;
- JSON config round trips.

Tests generate UUID-suffixed Redis keys and remove their own keys in `after`.

### Not Covered Automatically

There is currently no committed automated test for:

- HTTPS gateway-to-worker completion as an automated test;
- worker shutdown signals;
- hosted OpenAI inference;
- live local model inference;
- real model function-calling quality;
- job retry behavior;
- cross-turn conversational memory;
- malformed job data;
- lease expiry during a long job;
- Redis outages during event recording or lease release.

Use proportionate manual smoke tests when changing these areas.

## Recommended Validation Matrix

| Change area | Minimum validation |
| --- | --- |
| CLI parsing/output | `npm run check`, `npm start -- help`, targeted gateway command. |
| Provider URL/model logic | `npm run check`, `node --test test/openai-client.test.js`, worker smoke test. |
| Provider WebSocket mode | `npm run check`, `node --test test/openai-websocket.test.js`, and a multi-step worker smoke test. |
| Agent loop/tools | `npm run check`, `npm test`, mock or local Responses API tool-call smoke test. |
| Redis services/functions | `npm test` against real Redis. |
| Queue/worker | `npm run check`, start worker, submit a real or controlled job. |
| HTTPS/SSE gateway | `npm run check`, `node --test test/gateway.test.js`, render Compose, and run an HTTPS/SSE container smoke test. |
| Environment variables | Update `.env.example`, README, and this file; validate the affected process and run CLI `doctor` for gateway-client settings. |
| Docker Redis | `docker compose config`, `docker compose up -d redis`, Redis integration tests. |
| Production image/Compose | Render with `.env.production.example`, build the image, start an isolated project, run production CLI/gateway/worker smoke tests, and verify volume persistence. |

## Development Conventions

- Use modern JavaScript and ES Modules.
- Prefer small service methods over Redis calls scattered through
  gateway/worker code.
- Keep key prefixes under `harness:` to avoid collisions.
- Use `SCAN` rather than `KEYS` in production-facing list methods.
- Use Redis Functions for multi-command state transitions that must remain
  atomic.
- Await every Redis, BullMQ, and provider operation.
- Keep provider-specific behavior in `openai-client.js`.
- Keep queue lifecycle behavior in `src/queue`.
- Keep agent/tool behavior in `src/agent/loop.js`.
- Keep CLI commands thin; put reusable client protocol logic in
  `gateway-client.js` and server-side data logic in services.
- Preserve graceful shutdown of Redis, queue, gateway, and worker connections.
- Do not log API keys, Redis passwords, or raw authorization headers.
- Keep `.env` and `node_modules` untracked.
- Update README and `.env.example` with any user-visible behavior or new
  configuration.

## Change Playbooks

### Adding a CLI Command

1. Add usage text.
2. Add a switch branch in `main()`.
3. Keep parsing and output in the CLI.
4. Add or reuse an authenticated gateway endpoint when server data is needed.
5. Close gateway client/readline resources in `finally`.
6. Document the command in README and this file.
7. Add tests or a targeted smoke command.

### Adding a Redis Entity

1. Define the `harness:` key pattern.
2. Decide data type and TTL semantics.
3. Add a focused service.
4. Add or reuse a Redis Function if several writes must be atomic.
5. Avoid unbounded `KEYS`.
6. Add cleanup-safe integration tests.
7. Document the schema and retention.

### Adding Provider Support

1. Keep OpenAI-compatible behavior behind `openai-client.js`.
2. Define required endpoints and response fields.
3. Decide authentication rules explicitly.
4. Avoid weakening key requirements for non-loopback hosts.
5. Add URL/model-resolution tests.
6. Verify provider configuration in the worker process.
7. Verify a real inference and tool call where practical.

### Changing Agent Limits

1. Update environment defaults.
2. Update Redis `default` config expectations.
3. Keep the Redis Function rollback atomic.
4. Test exact-limit success and over-limit rejection.
5. Update `.env.example`, README, and this file.

## Known Limitations and Gotchas

- Session history is stored but not replayed into later jobs.
- Session `status` is created once and never transitions from `"created"`.
- Reusing a session can fail immediately with `SESSION_LOCKED`; there is no
  wait/requeue policy.
- Lease duration is fixed at 300 seconds in the worker call path.
- A CLI job timeout does not cancel server-side work.
- Gateway SSE polls BullMQ once per configured interval and does not cancel a
  job when a client disconnects.
- OpenAI-compatible requests each create a new session and do not support
  `previous_response_id`, client-defined tools, background mode, or the full
  Responses request schema.
- OpenAI-compatible streaming represents the whole agent turn as one response;
  internal function-call steps are not exposed as client tool calls.
- Normalized model stream events remain in BullMQ job progress while the
  retained job exists so reconnecting clients can replay them.
- The gateway currently has no built-in rate limiting or browser CORS policy;
  enforce these at the deployment edge when needed.
- Scoped SSE URLs remain valid while the referenced retained BullMQ job exists.
- The CLI depends on the gateway for all runtime commands and cannot access
  Redis or BullMQ directly.
- `MAX_RETRIES` is a BullMQ attempts count; with `1`, there is no retry.
- The first local `/v1/models` item is selected without filtering out embedding
  models.
- Redis `default` config is not schema-validated and overrides env-backed
  agent defaults.
- Config and skill keys do not expire.
- Each application process loads or replaces the `tinypaw` Redis Function
  library on its first atomic operation.
- Responses requests use `store: true`.
- WebSocket mode uses one sequential provider connection per queued turn; it
  does not multiplex concurrent responses on one socket.
- The OpenAI client is cached after first creation.
- Tool results are stored in session events and sent back to the model; do not
  put secrets in skills/config unless this is intended.
- `doctor` validates gateway TLS, queue readiness, and CLI token presence, but
  not worker availability or model inference.
- `local.json` is not a runtime configuration source.
- No CI workflow, formatter, linter, or type checker is currently configured.
- Development `docker-compose.yml` starts only Redis while CLI, gateway, and
  worker run on the host; production `compose.prod.yml` runs Redis, gateway,
  and worker in containers and provides an on-demand gateway-access-only CLI
  container.
- Queue payloads are not runtime-schema-validated.

## Documentation Synchronization

When behavior changes, update all applicable surfaces:

- `README.md` for users;
- `.env.example` for configuration;
- this `AGENTS.md` for implementation guidance;
- CLI usage text for commands;
- tests for executable expectations.

Do not document planned behavior as already implemented. Call out limitations
explicitly until the corresponding code and tests exist.
