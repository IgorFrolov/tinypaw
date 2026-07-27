# tinypaw

tinypaw is a queue-backed CLI agent built with Node.js, Redis, BullMQ, and the
OpenAI Responses API. It can use either the hosted OpenAI API or a local
OpenAI-compatible server such as LM Studio.

## Current capabilities

- One-shot and interactive CLI sessions.
- Asynchronous turn processing through BullMQ.
- Session events, leases, skills, configuration, and usage limits in Redis.
- Multi-step Responses API loop with custom function tools.
- Hosted OpenAI and local loopback endpoints.
- Automatic local model discovery through `GET /v1/models`.
- Static checks and Redis integration tests.

## Architecture

```text
CLI (run/chat)
      |
      v
BullMQ queue --> agent worker --> Responses API
                     |                 |
                     v                 v
                  Redis <-------- tool results
```

The worker currently exposes two tools to the model:

- `load_skill` loads a named skill from Redis.
- `load_config` loads a JSON configuration namespace from Redis.

## Requirements

- Node.js 20 or newer.
- Docker with Compose, or an existing Redis 8 server.
- One of:
  - an OpenAI API key;
  - a local server implementing `/v1/models` and `/v1/responses`.

## Installation

```sh
npm install
cp .env.example .env
docker compose up -d redis
```

Choose either the local or hosted provider configuration below, then run:

```sh
npm start -- doctor
```

`doctor` exits with a non-zero status if Redis, credentials, or the selected
local endpoint are unavailable.

## Local OpenAI-compatible API

LM Studio exposes the required OpenAI-compatible endpoints on port `1234` by
default. Start its local server, then configure `.env`:

```dotenv
OPENAI_API_KEY=
OPENAI_BASE_URL=http://127.0.0.1:1234
OPENAI_MODEL=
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

The local server must support the Responses API and custom function tools. LM
Studio documents these endpoints in its
[OpenAI compatibility guide](https://lmstudio.ai/docs/developer/openai-compat).

Provider settings are read from environment variables and `.env`.
`local.json` is not read by the application.

## Hosted OpenAI API

Leave `OPENAI_BASE_URL` empty and set the API key:

```dotenv
OPENAI_API_KEY=your-api-key
OPENAI_BASE_URL=
OPENAI_MODEL=
```

When `OPENAI_MODEL` is empty in hosted mode, the harness uses
`gpt-5.6-luna`. An explicit model overrides this default:

```dotenv
OPENAI_MODEL=gpt-5.6-terra
```

For a non-loopback custom endpoint, an API key is still required.

## Running the harness

The worker and CLI run as separate processes.

Terminal 1:

```sh
npm run worker
```

Terminal 2, one prompt:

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

## Production Docker Compose

The production stack is defined in `compose.prod.yml` and contains:

- `redis`: private Redis 8 with password authentication, AOF persistence, and
  a named volume;
- `worker`: the continuously running Node.js BullMQ worker;
- `cli`: an on-demand tools-profile service for CLI commands.

Create the production environment file and replace every placeholder:

```sh
cp .env.production.example .env.production
```

For hosted OpenAI, set `OPENAI_API_KEY`. For LM Studio running on the Docker
host, use:

```dotenv
OPENAI_API_KEY=
OPENAI_BASE_URL=http://host.docker.internal:1234
OPENAI_MODEL=google/gemma-4-12b
```

Build and start Redis and the worker:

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
- Worker and CLI wait for the Redis healthcheck.
- Node runs as the non-root `node` user in a read-only container filesystem.
- Linux capabilities are dropped and `no-new-privileges` is enabled.
- Worker receives a two-minute graceful shutdown window for in-flight jobs.
- Redis and Node share a private backend network; Node also has an egress
  network for model API access.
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
| `npm start -- doctor` | Check Redis and the selected model provider. |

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
| `OPENAI_TIMEOUT_MS` | `120000` hosted, `30000` local | OpenAI-compatible request timeout. |
| `REDIS_HOST` | `localhost` | Redis hostname. |
| `REDIS_PORT` | `6379` | Redis port. |
| `REDIS_PASSWORD` | none | Optional Redis password. |
| `REDIS_CONNECT_TIMEOUT_MS` | `3000` | Redis connection timeout. |
| `QUEUE_NAME` | `agent` | BullMQ queue name. |
| `MAX_RETRIES` | `1` | Maximum BullMQ job attempts. |
| `WORKER_CONCURRENCY` | `1` | Jobs processed concurrently by one worker. |
| `JOB_TIMEOUT_MS` | `120000` | Maximum time the CLI waits for a job result. |
| `MAX_AGENT_STEPS` | `6` | Responses API iterations allowed per turn. |
| `MAX_TOOL_CALLS` | `8` | Function calls allowed per turn. |
| `MAX_AGENT_BYTES` | `32768` | Input and tool-result byte budget per turn. |
| `SESSION_TTL_SECONDS` | `604800` | Redis lifetime for session and sandbox data. |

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
```

Run the complete test suite with Redis available:

```sh
npm test
```

The integration tests use unique key names and remove their Redis data after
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

### `LOCAL_OPENAI_MODEL_NOT_FOUND`

Load or download a generation model in the local server. Alternatively, set
`OPENAI_MODEL` to a valid model identifier returned by `/v1/models`.

### Job timeout

Make sure `npm run worker` is running and connected to the same Redis instance
and `QUEUE_NAME` as the CLI. Increase `JOB_TIMEOUT_MS` for slow local models.

### `AGENT_LIMIT_EXCEEDED`

The turn exceeded its step, tool-call, or byte budget. Review
`MAX_AGENT_STEPS`, `MAX_TOOL_CALLS`, and `MAX_AGENT_BYTES`.
