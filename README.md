# SMS Gateway

English | [简体中文](./README.zh-CN.md)

A lightweight, self-hosted SMS gateway for multi-project teams and independent developers. Apps use one HTTP API for verification codes and transactional notifications. The gateway runs TypeScript directly on Node 26, with Hono, Zod v4, and Drizzle-backed SQLite or PostgreSQL.

- HMAC request authentication, app IP allowlists, timestamp checks, and single-use nonces.
- Globally unique `requestId` values prevent duplicate submissions. A retry with the same business payload needs a fresh nonce and timestamp.
- IP and app rate limits, plus a concurrency semaphore and a circuit breaker per provider. These controls are local to each gateway process.
- Centralized template rendering and variable validation, submission and delivery auditing, and a responsive admin dashboard (`/admin` on builds that include the dashboard).
- OpenAPI 3.1 at [`/openapi.json`](http://127.0.0.1:3000/openapi.json).

## 30-second quick start

### Local: SQLite + mock

From the repository root, with Node 26:

```sh
npm install && npm start
```

In another terminal, run `curl -fsS http://127.0.0.1:3000/healthz`. SQLite initializes automatically at `./data/sms-gateway.db`; `mock` does not send real SMS. For a build with the dashboard, set `ADMIN_PASSWORD` and `ADMIN_SESSION_SECRET` before starting, then open [the admin page](http://127.0.0.1:3000/admin). Keep the development instance off public networks.

### Docker Compose: SQLite or PostgreSQL

Use Docker Compose v2.24+ (for optional `.env` support). The default stack runs only the gateway, publishes port 3000 on loopback, and persists SQLite in `sms_gateway_data`:

```sh
docker compose up --build -d
curl -fsS http://127.0.0.1:3000/healthz
```

If the first health request fails while the server starts, retry after `docker compose ps` shows `healthy`. To switch to the standalone PostgreSQL stack, stop the SQLite stack with `docker compose down` first. To try PostgreSQL locally in mock mode:

```sh
POSTGRES_PASSWORD="$(openssl rand -hex 24)" NODE_ENV=development SMS_PROVIDER=mock \
  docker compose -f docker-compose.postgres.yml up --build -d
```

For repeated runs, put the generated URL-safe `POSTGRES_PASSWORD` in a private `.env` and reuse it. Changing the variable does not rotate an existing database role's password. PostgreSQL 16 is not published to the host; a one-shot migration runs after the database is healthy, and the gateway starts only after migration succeeds. The stack defaults to `NODE_ENV=production` when not explicitly overridden. For production, configure real provider settings and admin secrets in `.env` before launching. If copying `.env.example` for Compose, remove `SQLITE_PATH` or set it under `/app/data` to keep SQLite on the named volume. `docker compose down` retains named volumes; removing volumes deletes stored data.

### Send and query with signed requests

Run this against a fresh **local, non-container** default SQLite instance, as the demo app allows only loopback source IPs. A request forwarded from the host into a container may appear to come from the Docker bridge; for production configure the app's actual trusted source IPs rather than widening the demo allowlist.

```sh
base=http://127.0.0.1:3000/api/v1
app=demo-app
secret=demo-secret-replace-in-prod  # Public demo only
request_id="demo-$(node -p 'crypto.randomUUID()')"
sign() {
  printf '%s' "$1" | node -e '
    const { createHmac } = require("node:crypto");
    const { readFileSync } = require("node:fs");
    process.stdout.write(createHmac("sha256", process.argv[1]).update(readFileSync(0)).digest("hex"));
  ' "$secret"
}

ts=$(date +%s)
nonce=$(node -p 'crypto.randomUUID()')
payload=$(printf '{"appId":"%s","mobile":"13800138000","nonce":"%s","requestId":"%s","templateCode":"LOGIN_CODE","timestamp":%s,"vars":{"code":"123456"}}' "$app" "$nonce" "$request_id" "$ts")
curl -fsS "$base/messages/send" -H 'Content-Type: application/json' \
  --data "${payload%\}},\"signature\":\"$(sign "$payload")\"}"
printf '\n'

ts=$(date +%s)
nonce=$(node -p 'crypto.randomUUID()')
query=$(printf '{"appId":"%s","nonce":"%s","operation":"query","requestId":"%s","timestamp":%s}' "$app" "$nonce" "$request_id" "$ts")
curl -fsS "$base/messages/$request_id" \
  -H "X-App-Id: $app" -H "X-Timestamp: $ts" -H "X-Nonce: $nonce" -H "X-Signature: $(sign "$query")"
printf '\n'
```

The signing input is compact JSON with recursively sorted object keys, no `signature` field, and no trailing newline. The timestamp is Unix seconds. The example's shell interpolation is only for fixed demo fields; production clients should serialize and escape values with a JSON library and keep signing secrets out of command arguments. An accepted submission is not proof of delivery. Query with `data.requestId` (the business ID); the top-level `requestId` is a trace ID. See [the API contract](./docs/CURRENT.md) for retry and callback behavior.

## Built-in providers

The eight vendor adapters use the providers' documented HTTP protocols as implemented at integration time. They and the configurable webhook adapter use native `fetch`, without vendor SDKs. All nine non-mock adapters have mocked tests; live sends and real callback interoperability have not been verified. Reports and PRs with sanitized fixtures are welcome.

| Provider | Integration | Verification |
| --- | --- | --- |
| `mock` | Local simulator for submissions and delivery reports | Offline flows verified |
| `aliyun` | Alibaba Cloud SMS | Mocked HTTP tests; live unverified |
| `tencent` | Tencent Cloud SMS | Mocked HTTP tests; live unverified |
| `huawei` | Huawei Cloud Message & SMS | Mocked HTTP tests; live unverified |
| `yunpian` | Yunpian SMS | Mocked HTTP tests; live unverified |
| `chuanglan` | Chuanglan 253 SMS | Mocked HTTP tests; live unverified |
| `twilio` | Twilio Messaging | Mocked HTTP tests; live unverified |
| `aws-sns` | Amazon SNS SMS | Mocked HTTP tests; live unverified |
| `vonage` | Vonage SMS API | Mocked HTTP tests; live unverified |
| `webhook` | Configurable HTTP adapter | Mocked HTTP tests; downstream interoperability unverified |

Phase-two candidates for community discussion (not implemented): MessageBird (Bird), Telnyx, and Sinch. Provider-specific capabilities can differ; see [the configuration matrix](./docs/CURRENT.md#m3-首批通道).

## Configuration and production safety

See [`.env.example`](./.env.example) for the full list. Compose reads `.env`; `npm start` does not. To load a local file explicitly, use `node --env-file=.env src/server.ts`.

| Settings | What to configure |
| --- | --- |
| `NODE_ENV`, `HOST`, `PORT`, `TRUST_PROXY` | Use `production`; leave proxy trust off unless a trusted proxy overwrites forwarded headers and direct access is blocked. |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `ADMIN_SESSION_SECRET` | Set a unique password (minimum 8 characters) and a separate random session secret (minimum 24). Keep the admin area behind TLS and restrict access. |
| `STORAGE_DRIVER`, `SQLITE_PATH`, `DATABASE_URL`, `SEED_DEMO_DATA` | Persist and back up data. Disable demo seeding, do not reuse a seeded database in production, and provision your own apps, IP allowlists, and approved templates. For non-Compose PostgreSQL, run `node scripts/migrate-postgres.ts` with `DATABASE_URL` exported first. |
| `SMS_PROVIDER`, provider-specific variables, `DELIVERY_WEBHOOK_SECRET` | Configure a real default provider and its credentials. Set a callback token; prefer the `x-webhook-token` header where supported. |
| `SIGNATURE_WINDOW_SECONDS`, `IP_RATE_LIMIT_*`, `PARTNER_RATE_LIMIT_*`, `PROVIDER_MAX_CONCURRENCY`, `CIRCUIT_BREAKER_*` | Tune signing skew, rate limits, concurrency, and circuit breaking for your traffic and provider quotas. |

Production startup rejects `mock`, `memory`, weak or placeholder admin credentials, and incomplete or placeholder settings for the selected provider. Use TLS and secret management; never commit real credentials, phone numbers, or deployment details. `/healthz` reports process status and does not actively test the database or providers.

## Checks and contributions

Run `npm run check` for sanitization, TypeScript, and automated tests. To include PostgreSQL locally, set `DATABASE_URL` and `TEST_DATABASE_URL` to the same **disposable empty** PostgreSQL 16 database, run `node scripts/migrate-postgres.ts`, then run `npm run check`. Tests write fixtures; never point them at an operational database.

## Compliance and disclaimer

Use this gateway only for lawful verification codes and transactional notices. Operators are responsible for local telecommunications, privacy, and anti-spam requirements, including consent where applicable, sender registration, and provider template approval. Do not use it for spam or unauthorized bulk messaging.

[MIT license](./LICENSE)
