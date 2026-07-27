# tinypaw

tinypaw is a queue-backed agent harness with Node.js and Rust CLI clients,
an HTTPS/SSE gateway, Redis, BullMQ, and the OpenAI Responses API. It can use
either the hosted OpenAI API or a local OpenAI-compatible server such as
LM Studio.

## Current capabilities

- One-shot and interactive Node and Rust CLI sessions.
- Asynchronous turn processing through BullMQ.
- Session events, leases, skills, configuration, and usage limits in Redis.
- Multi-step Responses API loop with custom function tools.
- Incremental model output from typed Responses API streaming events.
- SSE and persistent WebSocket provider transports.
- Hosted OpenAI and local loopback endpoints.
- Automatic local model discovery through `GET /v1/models`.
- Authenticated HTTPS turn submission with SSE lifecycle/result streaming.
- Node/Rust static checks, unit tests, and Redis integration tests.

## Architecture

```text
Node/Rust/API client <── HTTPS/SSE ──> gateway
                                         ├── session/skill APIs ──> Redis 8
                                         └── enqueue ──> BullMQ ──> worker
                                                                       ├──> Redis 8
                                                                       └──> Responses API
                                                                            (SSE/WebSocket)
```

The worker currently exposes two tools to the model:

- `load_skill` loads a named skill from Redis.
- `load_config` loads a JSON configuration namespace from Redis.

Both CLI implementations are gateway-only clients. They do not receive Redis
credentials, use BullMQ, or connect to the model provider. The gateway owns
queue submission and session/skill APIs; only the worker calls the model.

## Requirements

- Node.js 20 or newer.
- Docker with Compose, or an existing Redis 8 server.
- Rust 1.88 or newer when building the optional Rust CLI.
- A TLS certificate and private key for the gateway; OpenSSL is optional for
  generating the documented development certificate.
- One of:
  - an OpenAI API key;
  - a local server implementing `/v1/models` and streaming `/v1/responses`
    over SSE or WebSocket.

## Installation

```sh
npm install
cp .env.example .env
docker compose up -d redis
```

Choose either the local or hosted provider configuration below, configure the
`GATEWAY_*` client/server values as described under
[HTTPS + SSE gateway](#https--sse-gateway), then start the worker and gateway.
After both are ready, run:

```sh
npm start -- doctor
```

`doctor` exits with a non-zero status if the gateway is unavailable or the
CLI Bearer token is missing. Gateway health covers its BullMQ/Redis queue
connection. Provider connectivity is exercised by the worker when it processes
a turn, not by `doctor`.

## Local OpenAI-compatible API

LM Studio exposes the required OpenAI-compatible endpoints on port `1234` by
default. Start its local server, then configure `.env`:

```dotenv
OPENAI_API_KEY=
OPENAI_BASE_URL=http://127.0.0.1:1234
OPENAI_MODEL=
OPENAI_TRANSPORT=sse
```

Behavior in local mode:

- `/v1` is appended automatically when `OPENAI_BASE_URL` contains only an
  origin.
- An API key is optional for `127.0.0.1`, `localhost`, and `::1`.
- With an empty `OPENAI_MODEL`, the first identifier returned by `/v1/models`
  is selected.
- Set `OPENAI_MODEL` explicitly when the server exposes multiple generation
  models:

```dotenv
OPENAI_MODEL=google/gemma-4-12b
```

The local server must support typed `response.created`,
`response.output_text.delta`, and `response.completed` events and custom
function tools. With `OPENAI_TRANSPORT=sse`, it must accept `stream: true`
Responses requests; with `websocket`, it must accept `response.create`
messages. These event shapes follow the
[OpenAI streaming Responses guide](https://developers.openai.com/api/docs/guides/streaming-responses?api-mode=responses).
LM Studio documents its endpoints in the
[OpenAI compatibility guide](https://lmstudio.ai/docs/developer/openai-compat).

Provider settings are read from environment variables and `.env`.
`local.json` is not read by the application.

## Hosted OpenAI API

Leave `OPENAI_BASE_URL` empty and set the API key:

```dotenv
OPENAI_API_KEY=your-api-key
OPENAI_BASE_URL=
OPENAI_MODEL=
OPENAI_TRANSPORT=websocket
```

When `OPENAI_MODEL` is empty in hosted mode, the harness uses
`gpt-5.6-luna`. An explicit model overrides this default:

```dotenv
OPENAI_MODEL=gpt-5.6-terra
```

For a non-loopback custom endpoint, an API key is still required.

### Responses WebSocket mode

Set `OPENAI_TRANSPORT=websocket` to use the
[Responses API WebSocket mode](https://developers.openai.com/api/docs/guides/websocket-mode).
The worker derives `wss://api.openai.com/v1/responses` for hosted OpenAI, or
converts an HTTP(S) `OPENAI_BASE_URL` to `ws(s)` and appends `/responses`.
Use `OPENAI_WEBSOCKET_URL` only when a compatible provider exposes a different
full WebSocket endpoint:

```dotenv
OPENAI_TRANSPORT=websocket
OPENAI_WEBSOCKET_URL=wss://provider.example/custom/responses
```

One WebSocket is opened per queued agent turn and reused across its sequential
model/tool steps. Each step sends `response.create`; continuation sends only
the new tool outputs plus `previous_response_id`. `stream` and `background`
are omitted because streaming is implicit in WebSocket mode. The socket is
closed when the turn completes or fails.

This setting changes only the worker-to-provider transport. Node and Rust CLI
clients continue to use HTTPS plus SSE with the tinypaw gateway.

## Running the harness

The worker, gateway, and CLI run as separate processes.

Terminal 1:

```sh
npm run worker
```

Terminal 2:

```sh
npm run gateway
```

Terminal 3, one prompt:

```sh
npm start -- run "Explain the current project"
```

Interactive chat:

```sh
npm start -- chat
```

Continue using a known session:

```sh
npm start -- chat --session <session-id>
npm start -- run "Continue" --session <session-id>
```

Reusing a session preserves its event stream and mutual-exclusion lease, but
does not replay earlier messages into later model calls. It is not currently
full conversational memory.

## Rust CLI alternative

An alternative CLI is available in [`rust-cli`](rust-cli). It supports the
same `run`, `chat`, `session`, `skill`, and `doctor` commands:

```sh
npm run rust:build
rust-cli/target/debug/tinypaw-rs doctor
rust-cli/target/debug/tinypaw-rs run "Explain the current project"
```

Like the Node CLI, the Rust CLI is a standalone HTTPS client: `run` and `chat`
submit turns to the gateway and print model text deltas as they arrive over
SSE, while `session` and `skill` use authenticated gateway endpoints. Neither
CLI needs direct Redis or BullMQ access. See
[rust-cli/README.md](rust-cli/README.md) for Rust build and TLS details.

## HTTPS + SSE gateway

The production gateway accepts turns over HTTPS and streams BullMQ lifecycle
events and the terminal result as
[`text/event-stream`](https://html.spec.whatwg.org/dev/server-sent-events.html).

Submit a turn with the API token:

```sh
curl --fail \
  --cacert secrets/gateway-tls-cert.pem \
  -H "Authorization: Bearer <gateway-api-token>" \
  -H "Content-Type: application/json" \
  -d '{"input":"Explain the current project","sessionId":"api-demo"}' \
  https://localhost:8443/v1/turns
```

The `202` response contains `jobId`, `turnId`, `sessionId`, and a relative
`eventsUrl`. Connect to that URL with `curl -N`, `fetch()`, or browser
`EventSource`:

```sh
curl --fail --no-buffer \
  --cacert secrets/gateway-tls-cert.pem \
  "https://localhost:8443/v1/turns/<job-id>/events?token=<scoped-token>"
```

The stream emits BullMQ `state` events and forwards normalized model events:

```text
response.created
response.output_text.delta
response.completed
```

`response.completed` marks one model step, including steps that request a
function call. The separate `completed` or `failed` event terminates the whole
queued turn. Both CLIs print each `delta` immediately and avoid printing the
same final result twice.

The job-scoped token in `eventsUrl` allows native `EventSource` to authenticate
without exposing the main API token. Treat the URL as sensitive and close the
client after the turn-level terminal event.

Bearer-authenticated endpoints also provide remote CLI data operations:

```text
GET /v1/sessions
GET /v1/sessions/<session-id>
GET /v1/skills
GET /v1/skills/<skill-name>
PUT /v1/skills/<skill-name>  {"content":"..."}
```

For host-side development, configure the `GATEWAY_*` values in `.env` and run
`npm run gateway`. The production Compose service supplies those values and
files through its container configuration.

## Production Docker Compose

The production stack is defined in `compose.prod.yml` and contains:

- `redis`: private Redis 8 with password authentication, AOF persistence, and
  a named volume;
- `worker`: the continuously running Node.js BullMQ worker;
- `gateway`: the HTTPS ingress and SSE job stream;
- `cli`: an on-demand tools-profile service for CLI commands.

Create the production environment file and replace every placeholder:

```sh
cp .env.production.example .env.production
```

Create the gateway secret files referenced by `.env.production`:

```sh
mkdir -p secrets
openssl rand -hex 32 > secrets/gateway-api-token.txt
```

Place a trusted certificate chain and its matching private key at:

```text
secrets/gateway-tls-cert.pem
secrets/gateway-tls-key.pem
```

For loopback development only, a short-lived self-signed certificate can be
created with:

```sh
openssl req -x509 -newkey rsa:2048 -sha256 -nodes \
  -keyout secrets/gateway-tls-key.pem \
  -out secrets/gateway-tls-cert.pem \
  -days 1 -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost,DNS:gateway,IP:127.0.0.1" \
  -addext "extendedKeyUsage=serverAuth"
```

For host-side development with that certificate, set:

```dotenv
GATEWAY_URL=https://localhost:8443
GATEWAY_API_TOKEN_FILE=./secrets/gateway-api-token.txt
GATEWAY_CA_CERT_FILE=./secrets/gateway-tls-cert.pem
GATEWAY_TLS_CERT_FILE=./secrets/gateway-tls-cert.pem
GATEWAY_TLS_KEY_FILE=./secrets/gateway-tls-key.pem
```

The entire `secrets/` directory is gitignored. Ensure the files are readable
by Docker, then replace the remaining environment placeholders.

For hosted OpenAI, set `OPENAI_API_KEY`. For LM Studio running on the Docker
host, use:

```dotenv
OPENAI_API_KEY=
OPENAI_BASE_URL=http://host.docker.internal:1234
OPENAI_MODEL=google/gemma-4-12b
OPENAI_TRANSPORT=sse
```

Build and start the full production stack:

```sh
docker compose \
  --env-file .env.production \
  -f compose.prod.yml \
  up -d --build
```

Inspect status and logs:

```sh
docker compose --env-file .env.production -f compose.prod.yml ps
docker compose --env-file .env.production -f compose.prod.yml logs -f worker
docker compose --env-file .env.production -f compose.prod.yml logs -f gateway
```

Run CLI commands inside the production network:

```sh
docker compose --env-file .env.production -f compose.prod.yml run --rm cli doctor
docker compose --env-file .env.production -f compose.prod.yml run --rm cli run "Hello"
docker compose --env-file .env.production -f compose.prod.yml run --rm cli chat
docker compose --env-file .env.production -f compose.prod.yml run --rm cli session list
```

Stop containers while preserving Redis data:

```sh
docker compose --env-file .env.production -f compose.prod.yml down
```

The named Redis volume survives `down` and container replacement. The
following command also deletes persisted Redis data and must only be used when
that is intentional:

```sh
docker compose --env-file .env.production -f compose.prod.yml down --volumes
```

Production hardening currently included:

- Redis is not published to a host port.
- Redis starts with `appendonly yes` and `appendfsync everysec`.
- Worker and gateway wait for the Redis healthcheck; the tools-profile CLI
  waits for the gateway healthcheck.
- Node runs as the non-root `node` user in a read-only container filesystem.
- Linux capabilities are dropped and `no-new-privileges` is enabled.
- Worker receives a two-minute graceful shutdown window for in-flight jobs.
- Gateway terminates TLS 1.2 or newer and reads its API token, certificate,
  and private key through read-only Docker secrets.
- Only gateway publishes a host port. It uses separate `ingress` and private
  `backend` networks; CLI joins only `ingress`, while only worker joins the
  provider `egress` network.
- Container logs rotate at 10 MB with three retained files.

## CLI reference

| Command | Description |
| --- | --- |
| `npm start -- run "<prompt>"` | Queue one turn and print the result. |
| `npm start -- chat` | Start an interactive session. |
| `npm start -- session list` | List stored sessions. |
| `npm start -- session show <id>` | Print session metadata and recent events. |
| `npm start -- skill list` | List stored skills. |
| `npm start -- skill get <name>` | Print a skill. |
| `npm start -- skill put <name> "<content>"` | Create or replace a skill. |
| `npm start -- doctor` | Check gateway TLS/readiness and CLI token configuration. |

If skill content is omitted, `skill put` prompts for it interactively:

```sh
npm start -- skill put reviewer
```

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `OPENAI_API_KEY` | none | Hosted/custom API credential; optional for loopback endpoints. |
| `OPENAI_BASE_URL` | OpenAI default | Custom API origin or base path. `/v1` is appended only to an origin-only URL. |
| `OPENAI_MODEL` | provider-dependent | Hosted default is `gpt-5.6-luna`; local default is the first discovered model. |
| `OPENAI_TRANSPORT` | `sse` | Worker provider transport: `sse` or `websocket`. |
| `OPENAI_WEBSOCKET_URL` | derived | Optional full `ws://` or `wss://` Responses endpoint override. |
| `OPENAI_TIMEOUT_MS` | `120000` hosted, `30000` local | OpenAI-compatible request timeout. |
| `REDIS_HOST` | `localhost` | Redis hostname. |
| `REDIS_PORT` | `6379` | Redis port. |
| `REDIS_PASSWORD` | none | Optional Redis password. |
| `REDIS_CONNECT_TIMEOUT_MS` | `3000` | Redis connection timeout. |
| `QUEUE_NAME` | `agent` | BullMQ queue name; it must match between gateway and worker. |
| `MAX_RETRIES` | `1` | Maximum BullMQ job attempts. |
| `WORKER_CONCURRENCY` | `1` | Jobs processed concurrently by one worker. |
| `JOB_TIMEOUT_MS` | `120000` | Maximum time a CLI waits for the terminal SSE result. |
| `MAX_AGENT_STEPS` | `6` | Responses API iterations allowed per turn. |
| `MAX_TOOL_CALLS` | `8` | Function calls allowed per turn. |
| `MAX_AGENT_BYTES` | `32768` | Input and tool-result byte budget per turn. |
| `SESSION_TTL_SECONDS` | `604800` | Redis lifetime for session and sandbox data. |
| `GATEWAY_URL` | `https://localhost:8443` | Gateway base URL used by both CLIs; HTTPS is required. |
| `GATEWAY_API_TOKEN` | none | Bearer token used by direct gateway/CLI processes; the production containers use `GATEWAY_API_TOKEN_FILE`. |
| `GATEWAY_API_TOKEN_FILE` | none | File containing the Bearer token; read by the gateway and both CLIs. |
| `GATEWAY_CA_CERT_FILE` | none | Additional PEM CA certificate used by both CLIs. |
| `GATEWAY_CONNECT_TIMEOUT_MS` | `3000` | CLI gateway connection timeout. |
| `GATEWAY_HOST` | `0.0.0.0` | Gateway listen address inside its process/container. |
| `GATEWAY_PORT` | `8443` | Gateway HTTPS listen port. |
| `GATEWAY_TLS_CERT_FILE` | none | PEM certificate chain path; required by gateway. |
| `GATEWAY_TLS_KEY_FILE` | none | PEM private-key path; required by gateway. |
| `GATEWAY_MAX_BODY_BYTES` | `65536` | Maximum JSON request body size. |
| `GATEWAY_POLL_INTERVAL_MS` | `250` | BullMQ state polling interval per SSE stream. |
| `GATEWAY_HEARTBEAT_MS` | `15000` | SSE comment heartbeat interval. |

Production Compose additionally uses `GATEWAY_BIND_ADDRESS` (default
`0.0.0.0`), `GATEWAY_HTTPS_PORT` (default `8443`) for host-side publishing,
and `GATEWAY_INTERNAL_URL` (default `https://gateway:8443`) for its on-demand
CLI container. The internal hostname must be present in the TLS certificate.
It also accepts `APP_IMAGE` (default `tinypaw:latest`) and
`REDIS_VOLUME_NAME` (default `tinypaw-redis-data`).

The Redis configuration stored under `harness:config:default`, when present,
can override the agent's model, instructions, and limit values.

## Redis data

The harness uses these key families:

```text
harness:session:<session-id>
harness:session:<session-id>:events
harness:session:<session-id>:lease
harness:sandbox:<turn-id>
harness:skill:<name>
harness:config:<namespace>
```

BullMQ creates its own keys using the configured queue name.

Atomic session, lease, and sandbox transitions use the `tinypaw` Redis
Function library. The application installs or replaces the library on its
first atomic operation and invokes its functions with `FCALL`.

## Validation

Run static syntax checks:

```sh
npm run check
npm run rust:check
```

Run the complete test suite with Redis available:

```sh
npm test
npm run rust:test
```

The Redis integration tests use unique key names and remove their data after
completion.

## Troubleshooting

### `OPENAI_API_KEY_MISSING`

Set `OPENAI_API_KEY` for the hosted API, or set `OPENAI_BASE_URL` to a local
loopback endpoint.

### `OPENAI_MODELS_REQUEST_FAILED`

Make sure the local server is running and that this request succeeds:

```sh
curl http://127.0.0.1:1234/v1/models
```

### `OPENAI_TRANSPORT_INVALID`

Set `OPENAI_TRANSPORT` to exactly `sse` or `websocket`.

### `OPENAI_WEBSOCKET_URL_INVALID`

When overriding the derived endpoint, provide a full `ws://` or `wss://` URL
in `OPENAI_WEBSOCKET_URL`.

### `LOCAL_OPENAI_MODEL_NOT_FOUND`

Load or download a generation model in the local server. Alternatively, set
`OPENAI_MODEL` to a valid model identifier returned by `/v1/models`.

### Job timeout

Make sure the gateway and worker are running and that both use the same Redis
instance and `QUEUE_NAME`. A client timeout or SSE disconnect does not cancel
the queued job. Increase `JOB_TIMEOUT_MS` for slow local models.

### Gateway TLS or authorization failure

Check that `GATEWAY_URL` uses `https://`, the URL hostname is present in the
certificate SANs, `GATEWAY_CA_CERT_FILE` trusts the issuing CA/certificate,
and the CLI token matches the gateway token. There is no insecure TLS bypass.

### `AGENT_LIMIT_EXCEEDED`

The turn exceeded its step, tool-call, or byte budget. Review
`MAX_AGENT_STEPS`, `MAX_TOOL_CALLS`, and `MAX_AGENT_BYTES`.
