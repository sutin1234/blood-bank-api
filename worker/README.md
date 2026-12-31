# Cloudflare Worker deployment

Cloudflare Workers run JavaScript/WASM isolates, not the native Linux Blood server binary
(HTTP + SQLite). `worker/src/index.js` is a small delivery adapter that mirrors the Blood API
contract 1:1 on Workers, backed by **Cloudflare D1** (SQLite-compatible):

| Method | Route | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | public | Health + D1 readiness check |
| GET | `/docs` / `/docs/` | public | Swagger UI (`unpkg.com/swagger-ui-dist@5.36.0`) |
| GET | `/docs/openapi.json` | public | OpenAPI 3.1 spec generated from `BankApi.Http.contract()` |
| GET | `/api/donors?limit=&offset=` | any key | List donors (paginated) |
| POST | `/api/donors` | admin | Create donor |
| GET | `/api/blood/inventory` | any key | Stock per blood type |
| POST | `/api/blood/donations` | admin | Record donation |
| GET | `/api/blood/requests?limit=&offset=` | any key | List blood requests (paginated) |
| POST | `/api/blood/requests` | admin | Create blood request |
| GET | `/api/audit-logs?limit=&offset=` | any key | Audit trail (paginated) |

Behavior matches the Blood app:

- `Authorization: Bearer <token>` or `X-API-Key`; public `/health`, `/docs*`; admin/readonly roles
  (`403` for readonly writes); `401` + `WWW-Authenticate: Bearer realm="blood-bank-api"`.
- Same JSON error envelope (`{"code","message"}`), status mapping (`400` validation / bad query,
  `404`, `405`, `422` malformed/unknown JSON fields, `429`, `500`), pagination bounds and
  validation limits.
- Entity write + `audit_logs` insert in one D1 `batch()` transaction using `last_insert_rowid()`.
- Per-actor fixed-window rate limit (`429` + `Retry-After` + `X-RateLimit-*`); public paths exempt.
- Outermost request logger emits `http_request` + `http_response` JSON lines with the same
  `LogRecord` fields (`X-Request-Id` echoed/generated, no request/response bodies logged) to
  Workers Logs via `console.log/warn/error`.

## Files

- `wrangler.toml` — Worker `bank-api`, entry `src/index.js`, D1 binding `DB` → `bank-api-db`.
- `src/index.js` — router, auth, rate limit, validation, logging, D1 repositories.
- `src/openapi.js` — OpenAPI spec snapshot from the Blood contract.
- `schema.sql` — D1 schema mirroring `migrations/001_init.sql` + `002_audit_logs.sql`.

## Deploy

Prerequisites: `wrangler@4.177.0` (`npx wrangler@4.177.0`) and Cloudflare auth via
`wrangler login` or `CLOUDFLARE_API_TOKEN` (for the no-login temporary preview path, append
`--temporary` to `deploy`, `d1 create`, and `d1 execute`).

```sh
# 1. Create the D1 database (once) and copy its database_id into wrangler.toml.
cd worker
npx wrangler@4.177.0 d1 create bank-api-db

# 2. Apply the schema (idempotent).
npx wrangler@4.177.0 d1 execute bank-api-db --file schema.sql --remote

# 3. Deploy.
npx wrangler@4.177.0 deploy
```

Root helper targets:

```sh
make worker-schema        # apply worker/schema.sql to remote D1
make worker-deploy        # deploy with your logged-in / token account
make worker-deploy-temp   # deploy to a temporary preview account (claim URL printed)
make worker-dev           # local worker on http://127.0.0.1:8787
```

For local `worker-dev`, apply the schema to the local D1 first:

```sh
cd worker && npx wrangler@4.177.0 d1 execute bank-api-db --local --file schema.sql
```

## Configuration

| Name | Default | Description |
| --- | --- | --- |
| `BANK_API_KEYS` (secret/var) | dev keys | Comma-separated `token:actor:role` (`admin`/`readonly`). Use `wrangler secret put BANK_API_KEYS` for real deployments. |
| `BANK_RATE_LIMIT_MAX` (var) | `100` | Max requests per actor per window (`0` → `1`). |
| `BANK_RATE_LIMIT_WINDOW_MS` (var) | `60000` | Fixed window in milliseconds. |
| `DB` (binding) | — | D1 database populated by `schema.sql`. |

Default keys when `BANK_API_KEYS` is unset: `dev-api-key` (`dev-admin`, admin) and
`dev-readonly-key` (`dev-readonly`, readonly) — **dev only**, override before sharing the URL.

```sh
curl https://<worker-host>/health
curl -H 'Authorization: Bearer dev-api-key' https://<worker-host>/api/donors
curl -H 'X-API-Key: dev-api-key' -H 'Content-Type: application/json' \
  -d '{"name":"Somchai","blood_type":"O+","phone":"081-000-0000"}' \
  https://<worker-host>/api/donors
```

## Differences from the Blood server

- **Temporary preview account**: `wrangler deploy --temporary` provisions a throwaway Cloudflare
  account. Open the claim URL printed by wrangler within 60 minutes to keep the deployment and
  D1 database; otherwise the account and its workers.dev URL expire.
- **Rate limiting** is per-isolate in memory (same algorithm as `RateLimitWrap`, but not shared
  across Cloudflare PoPs). Use a Durable Object or KV for globally consistent limits at scale.
- **Logs** go to Cloudflare Workers Logs (`wrangler tail` / dashboard), not stderr of a process.
- **Database** is D1 over Cloudflare's network; D1 has no interactive `BEGIN IMMEDIATE`; D1
  `batch()` provides transactional entity+audit writes.
- No graceful-shutdown lifecycle records (`server_start` / `server_stop`) — Workers are stateless.
