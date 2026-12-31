# blood-bank-api

Blood Bank REST API built with Blood `http`, `sql`/`sql.sqlite`, and embedded Swagger UI.
Production-oriented: API key auth + roles, rate limiting, structured JSON logs, pagination,
transactional audit trail, readiness health check and graceful shutdown.

## Run

```sh
blood run
```

- API: `http://localhost:8081`
- Swagger UI: `http://localhost:8081/docs`
- OpenAPI JSON: `http://localhost:8081/docs/openapi.json`

The server uses `bank.db` (SQLite, WAL mode) and applies migrations on startup. It stops cleanly
when it receives `SIGINT` or `SIGTERM`, draining in-flight requests for up to 5 seconds.

`Makefile` wraps the common commands: `make check`, `make test`, `make build`,
`make docker-build`, `make up`, `make down`, `make logs`. The default build target is
`dist/bank-api`.

> **Production:** the default development API keys (`dev-api-key`, `dev-readonly-key`) are only
> for local use. Set `BANK_API_KEYS` in every non-local environment.

### Docker Compose

```sh
cp .env.example .env          # adjust keys/limits; dev defaults work out of the box
make docker-build             # blood build -> dist/bank-api, then docker compose build
docker compose up -d          # or: make up
```

- API: `http://localhost:8081` (host port from `BANK_HOST_PORT`; container listens on `0.0.0.0:8080`).
- SQLite data is persisted in the `bank_data` volume mounted at `/data` (`BANK_DB_PATH=/data/bank.db`).
- The image runs as non-root user `bank` (uid `10001`) on a read-only root filesystem with `/tmp`
  as tmpfs; only `/data` is writable.
- `HEALTHCHECK` probes `/health` every 30s without needing `curl` in the runtime image.
- The Blood compiler is not shipped as a base image, so the Linux server binary is built on the
  host first (`make build`, or `blood build bank_api.main --release -o dist/bank-api`) and copied
  into `ubuntu:24.04` at the same glibc generation. Pass `BLOOD_TARGET=linux-x64` to `make build`
  if your host's Blood default target is not Linux x86-64.

### Cloudflare Worker

Cloudflare Workers cannot run the native Blood Linux binary, so `worker/` is a JavaScript
delivery adapter backed by **Cloudflare D1** (SQLite) that mirrors the same API contract,
auth/roles, validation, error envelope, pagination, transactional audit writes, rate limiting
and structured `http_request`/`http_response` logs (to Workers Logs).

```sh
make worker-schema              # apply worker/schema.sql to remote D1 (bank-api-db)
make worker-deploy              # deploy with wrangler login / CLOUDFLARE_API_TOKEN
make worker-deploy-temp         # deploy to a temporary preview account (claim URL printed)
make worker-dev                 # local worker on http://127.0.0.1:8787
```

See [`worker/README.md`](worker/README.md) for D1 setup, `wrangler.toml` bindings, env vars
(`BANK_API_KEYS`, `BANK_RATE_LIMIT_MAX`, `BANK_RATE_LIMIT_WINDOW_MS`), live smoke-test commands
and the differences from the Blood server (per-isolate rate limit, D1 `batch()` transactions,
temporary preview account expiry unless claimed).

### Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `BANK_API_HOST` | `127.0.0.1` | Bind address: `127.0.0.1`/`localhost` (loopback) or `0.0.0.0` (all interfaces; required in Docker). Invalid values fall back to `127.0.0.1`. |
| `BANK_API_PORT` | `8081` | Listen port (`1..65535`, invalid falls back to `8081`). |
| `BANK_DB_PATH` | `bank.db` | SQLite database file path. |
| `BANK_API_KEYS` | dev keys | Comma-separated `token:actor:role`; role is `admin` (default) or `readonly`. |
| `BANK_RATE_LIMIT_MAX` | `100` | Max requests per actor per window (`0` is clamped to `1`). |
| `BANK_RATE_LIMIT_WINDOW_MS` | `60000` | Fixed rate-limit window in milliseconds. |
| `BANK_SQLITE_READERS` | `4` | SQLite reader connections in the pool. |
| `BANK_SQLITE_BUSY_MS` | `5000` | SQLite busy timeout in milliseconds. |

Example:

```sh
BANK_API_HOST=0.0.0.0 BANK_API_PORT=8081 \
BANK_DB_PATH=/var/lib/bank-api/bank.db \
BANK_API_KEYS='prod-admin:alice:admin,prod-readonly:bob:readonly' \
BANK_RATE_LIMIT_MAX=120 BANK_RATE_LIMIT_WINDOW_MS=60000 \
blood run
```

## Authentication & authorization

- Public paths (no API key): `GET /health`, `GET /docs`, `GET /docs/openapi.json`.
- All `/api/*` paths require either `Authorization: Bearer <token>` or `X-API-Key: <token>`.
- Missing/invalid key → `401` with `WWW-Authenticate: Bearer realm="blood-bank-api"`.
- `readonly` keys can call `GET` endpoints; write methods → `403`.

Development keys: `dev-api-key` (`dev-admin`, admin) and `dev-readonly-key` (`dev-readonly`, readonly).

## API behavior

### Errors

Every error uses one JSON envelope:

```json
{"code":"bad_request","message":"invalid blood_type; expected one of A+, A-, B+, B-, AB+, AB-, O+, O-"}
```

- `400` validation / bad query parameters; `401` unauthorized; `403` forbidden;
  `404` unknown route or missing donor; `405` wrong method; `422` malformed/unknown JSON field;
  `429` rate limited; `500` storage/internal failure.
- Unknown routes, wrong methods and derived API errors (RFC 9457 problems) are normalized into
  the same envelope while preserving status, headers and the error message.

### Pagination

`GET /api/donors`, `GET /api/blood/requests`, and `GET /api/audit-logs` accept
`?limit=<1..100>&offset=<>=0>` (defaults `limit=20`, `offset=0`) and return:

```json
{"items":[],"total":0,"limit":20,"offset":0}
```

Invalid bounds or non-numeric values return `400`.

### Rate limiting

Per-actor fixed window (`actor` is the API key actor; requests without a valid key share the
`anonymous` bucket). Responses include `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and
`X-RateLimit-Reset`. Exceeding the limit returns `429` with `Retry-After` (seconds) and
`X-RateLimit-Remaining: 0`. Public docs/health paths are not rate limited.

### Validation

- `name`, `patient_name`: trimmed; required; max 200 characters.
- `blood_type`: trimmed; one of `A+ A- B+ B- AB+ AB- O+ O-`.
- `phone`: trimmed; optional (defaults to `""`); max 32 chars; only digits, space, `+`, `-`, `(`, `)`.
- `units`: must be `> 0`; donation requires an existing donor.
- Request bodies reject unknown JSON fields (`422`).

### Audit trail

Every successful create/record operation inserts the entity row **and** its `audit_logs` row in
a single `BEGIN IMMEDIATE` SQLite transaction (`sql.tx_write`). If the audit insert fails, the
entity write is rolled back. `GET /api/audit-logs` lists entries (`id, actor, action, entity,
entity_id, details, created_at`) with pagination.

Actions: `donor.created`, `donation.recorded`, `blood_request.created`.

### Logging

One JSON object per line on stderr. `RequestLogWrap` (outermost layer) emits **two records for
every request** — including rejected (`401`/`403`/`404`/`429`) responses:

```json
{"ts_ms":1798640126974,"level":"info","event":"http_request","request_id":"req-1","method":"POST","path":"/api/donors","query":"","status":0,"latency_ms":0,"actor":"dev-admin","content_type":"application/json","bytes":58,"user_agent":"curl/8.7.1","message":""}
{"ts_ms":1798640126976,"level":"info","event":"http_response","request_id":"req-1","method":"POST","path":"/api/donors","query":"","status":201,"latency_ms":2,"actor":"dev-admin","content_type":"application/json","bytes":61,"user_agent":"curl/8.7.1","message":""}
```

- `http_request` — logged when the request enters the chain: `method`, `path`, `query`, `actor`,
  request `content_type`, body `bytes`, `user_agent`; `status` is `0` and `latency_ms` is `0`.
- `http_response` — logged after the inner stack answers: `status`, `latency_ms`, response
  `content_type` and `bytes`; `level` is `error` for `>= 500`, `warn` for `>= 400`, else `info`.
- Request/response bodies are never logged (avoids leaking donor/patient data); only sizes and
  content types are recorded.
- `X-Request-Id` is echoed from the request or generated (`req-<n>`), returned on the response,
  and included in both records. Startup/stop lifecycle events use `event:"server_start"` /
  `"server_stop"` (same record shape, `actor:"system"`, empty request fields).

## Architecture

Clean Architecture with dependencies pointing inward:

```
package.blood                 manifest (src: "src", entry bank_api.main)
package.lock                  pinned dependencies
workspace.blood               workspace members + capability grants
Dockerfile / compose.yaml     container runtime (prebuilt Linux binary) + compose stack
Makefile                      check / test / build / docker-build / up / down / logs
.env.example                  documented environment template
migrations/                   SQLite schema reference SQL, mirrors runtime migrations
  001_init.sql                v1 core tables (donors, donations, blood_requests)
  002_audit_logs.sql          v2 audit_logs + lookup indexes
src/
  main.blood                  composition root (config, wiring, signals, graceful shutdown)
  config.blood                environment config + API keys/roles + bind address
  api/                        transport / interface adapters
    api.blood                 @derive(http.Api) contract
    api_live.blood            BankApiLive -> BankService + actor from AuthService
    dto.blood                 JSON request/response DTOs + pagination envelopes
    auth.blood                API key auth/roles (AuthService + AuthLive)
    middleware.blood          RequestLogWrap -> RateLimitWrap -> AuthWrap -> JsonErrorWrap
    status.blood              DomainError -> HTTP status mapping
  observability/
    logger.blood              LogRecord + Logger + JsonLogger (stderr JSON lines)
  services/                   use cases + ports
    bank_service.blood        BankService + BankServiceLive
    ports.blood               Donor/Donation/BloodRequest/Audit/WriteStore/HealthProbe ports
  domain/                     pure business rules (no http/sql dependencies)
    donor.blood               Donor, NewDonor, validation/normalization
    donation.blood            Donation, NewDonation, validation
    blood_request.blood       BloodRequest, NewBloodRequest, validation/normalization
    inventory.blood           StockLevel, InventoryItem, inventory assembly
    audit.blood               AuditLog, AuditDraft
    pagination.blood          Page + pagination bounds
    blood_type.blood          supported blood types
    errors.blood              DomainError
  repositories/               persistence adapters
    migrations.blood          schema migrations (v1 core, v2 audit_logs + indexes)
    repositories.blood        SQLite repositories, transactional WriteStore, HealthProbe
  tests/                      unit + integration tests
libs/swagger_ui/              embedded Swagger UI library (workspace member)
worker/                       Cloudflare Worker adapter (JS + D1, mirrors the API contract)
  wrangler.toml               Worker name, entry, D1 binding DB -> bank-api-db
  schema.sql                  D1 schema mirroring migrations/*
  src/index.js                router, auth, rate limit, validation, logging, D1 repos
  src/openapi.js              OpenAPI spec snapshot from BankApi.Http.contract().openapi()
```

Namespaces follow the folder layout: `bank_api.api`, `bank_api.services`, `bank_api.domain`,
`bank_api.repositories`, `bank_api.observability`, `bank_api.config` and `bank_api` (entry).

Middleware order (outermost first): `RequestLogWrap` → `RateLimitWrap` → `AuthWrap` →
`JsonErrorWrap` → `BankApi.Http.App` (+ `swagger_ui.DocsWithConfig`). Because wrappers run after
route matching they also see `404`/`405`/`OPTIONS` responses and normalize them.

### Adding a feature

1. Add domain model/rules in `src/domain/`.
2. Add/extend a port in `src/services/ports.blood` if persistence is needed.
3. Add use-case method to `BankService` and `BankServiceLive`.
4. Implement the port in `src/repositories/repositories.blood` (and a migration; mirror it in
   `migrations/NNN_name.sql` and extend `src/tests/migrations_tests.blood`).
5. Add DTOs + route in `src/api/` and wire in `src/api/api_live.blood`.
6. Add tests in `src/tests/` and run `blood check && blood test`.

## Tests

```sh
blood check
blood test
```

40 tests cover:

- `src/tests/domain_tests.blood` — validation rules, blood-type catalogue, inventory expansion, status mapping
- `src/tests/application_tests.blood` — use cases, pagination, normalization, error propagation
- `src/tests/infrastructure_tests.blood` — SQLite repositories, transactional audit writes, rollback on audit failure
- `src/tests/migrations_tests.blood` — runtime migrations match the `migrations/*.sql` reference files
- `src/tests/http_tests.blood` — HTTP handlers, error envelopes, DTO defaults
- `src/tests/api_tests.blood` — end-to-end routes, pagination, audit trail, validation, Swagger UI
- `src/tests/middleware_tests.blood` — auth/roles, rate limiting + window reset, request logs, graceful shutdown signal
- `src/tests/config_tests.blood` — env parsing/fallbacks, bind address and API key parsing
- `src/tests/observability_tests.blood` — structured JSON logger
- `libs/swagger_ui/swagger_ui_tests.blood` — Swagger UI rendering, paths, escaping, HEAD/method handling

Runtime migrations live in `src/repositories/migrations.blood` and run automatically at startup;
`migrations/001_init.sql` and `migrations/002_audit_logs.sql` mirror the same DDL for DBAs and
review.

## Endpoints

| Method | Endpoint | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | public | Health + SQLite readiness check |
| GET | `/api/donors?limit=&offset=` | any key | List donors (paginated) |
| POST | `/api/donors` | admin | Create donor |
| GET | `/api/blood/inventory` | any key | Inventory by blood type |
| POST | `/api/blood/donations` | admin | Record donation |
| GET | `/api/blood/requests?limit=&offset=` | any key | List blood requests (paginated) |
| POST | `/api/blood/requests` | admin | Create blood request |
| GET | `/api/audit-logs?limit=&offset=` | any key | List audit trail (paginated) |

## Production Checklist

ดูสถานะ Testing & Production Readiness ได้ที่ [`PRODUCTION_CHECKLIST.md`](PRODUCTION_CHECKLIST.md)
