# tinypaw Rust CLI

`tinypaw-rs` is a standalone alternative client for tinypaw's HTTPS gateway.
It submits `run` and `chat` turns over HTTPS, prints
`response.output_text.delta` chunks as they arrive over SSE, and uses
authenticated gateway endpoints for session and skill commands. It does not
require Node.js, BullMQ, Redis credentials, or model-provider credentials on
the client host.

It uses the same gateway API as the Node CLI:

```text
tinypaw-rs ── HTTPS ──> gateway ──> BullMQ/Redis
             <─ SSE ──             worker ──> model provider
```

## Build

From the repository root:

```sh
cargo build --manifest-path rust-cli/Cargo.toml
```

The binary is written to `rust-cli/target/debug/tinypaw-rs`.

## Configuration

The CLI loads `.env` from the current directory or its parents and uses:

```dotenv
GATEWAY_URL=https://localhost:8443
GATEWAY_API_TOKEN_FILE=./secrets/gateway-api-token.txt
GATEWAY_CA_CERT_FILE=./secrets/gateway-tls-cert.pem
GATEWAY_CONNECT_TIMEOUT_MS=3000
JOB_TIMEOUT_MS=120000
```

`GATEWAY_API_TOKEN` takes precedence over the token file. A certificate in
`GATEWAY_CA_CERT_FILE` is added to the client trust store; this is useful for a
private CA or the documented loopback self-signed certificate.
`GATEWAY_TLS_CERT_FILE` is also accepted as a CA-file fallback so the
production example environment works for both the gateway process and the
host-side Rust client.

The client requires an `https://` gateway URL. It intentionally has no
insecure TLS bypass.

Configuration ownership is split deliberately:

- the Rust CLI needs only `GATEWAY_*` client settings and `JOB_TIMEOUT_MS`;
- the gateway owns Redis/BullMQ access;
- the worker owns provider settings and model calls.

## Commands

```sh
rust-cli/target/debug/tinypaw-rs help
rust-cli/target/debug/tinypaw-rs doctor
rust-cli/target/debug/tinypaw-rs run "Hello"
rust-cli/target/debug/tinypaw-rs chat
rust-cli/target/debug/tinypaw-rs session list
rust-cli/target/debug/tinypaw-rs session show <id>
rust-cli/target/debug/tinypaw-rs skill list
rust-cli/target/debug/tinypaw-rs skill get <name>
rust-cli/target/debug/tinypaw-rs skill put <name> "<content>"
```

Start the production Docker stack, including `gateway`, before using the CLI.
The Compose `cli` service runs the Node implementation; run `tinypaw-rs`
against the gateway's published HTTPS address from the host or another trusted
client environment.

`doctor` verifies the configured endpoint, token presence, TLS connection, and
gateway queue readiness. It does not verify that a worker is consuming jobs or
that the model provider can complete an inference.

The gateway may emit several model-level `response.completed` events during a
tool-calling turn. The Rust CLI keeps reading until the separate turn-level
`completed` or `failed` event and avoids repeating an already streamed final
answer.

Reusing `--session` keeps the same stored event stream and session lease. The
worker does not currently replay previous turns as model conversation history.
See the [main README](../README.md) for gateway certificate generation,
production Compose, and the complete architecture.

## Validation

```sh
cargo fmt --manifest-path rust-cli/Cargo.toml --check
cargo clippy --manifest-path rust-cli/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path rust-cli/Cargo.toml
```

From the repository root, the equivalent convenience commands are
`npm run rust:check` and `npm run rust:test`.
