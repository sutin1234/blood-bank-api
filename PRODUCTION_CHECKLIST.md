# Testing & Production Checklist

Status ของ `bank-api` ณ ปัจจุบัน — `[x]` หมายถึงมีแล้ว, `[ ]` หมายถึงยังไม่มี

## Testing

- [x] **Unit และ Integration Tests** — 40 tests ผ่านทั้งหมด (`blood test`)
  - Unit: domain, application, config, observability, infrastructure, HTTP mapping, Swagger UI helpers
  - Integration: end-to-end routes ผ่าน `http.Call.Loopback` + `sql.sqlite.MemoryWith`, middleware stack
    (auth/rate limit/request log), transaction rollback, graceful shutdown ด้วย `Signals.Test`
  - ยังไม่มี live-server integration test ที่เปิด TCP port จริงในชุด test (ทดสอบ graceful shutdown
    ผ่าน `serve_on_signals` + `Signals.Test` บน loopback listener แทน)

## Production Readiness

- [x] **Request validation** — validation + normalization ใน domain layer
  - donor: trim `name` (required, ≤ 200), `blood_type` หนึ่งใน 8 กลุ่ม, `phone` optional (default `""`, ≤ 32, เฉพาะ digits/space/`+`/`-`/`(`/`)`)
  - donation: `units > 0`, ตรวจว่า donor มีอยู่จริง (404)
  - blood request: trim `patient_name` (required, ≤ 200), `blood_type` ถูกต้อง, `units > 0`
  - malformed JSON → `422`, unknown JSON field → `422` (`deny_unknown_fields`), pagination bounds → `400`

- [x] **HTTP Status Code และ Error Handling** — mapping ผ่าน `DomainError` + `impl http.Status`
  - `Validation` → `400`, `NotFound` → `404`, `Storage` → `500`
  - derived API decode body ผิด → `422`, route/method ผิด → `404`/`405`
  - ทุก error ถูก normalize เป็น JSON envelope `{"code":"...","message":"..."}` ผ่าน `JsonErrorWrap`
    (แปลง plain-text framework error และ RFC 9457 problem จาก derived API)
  - `X-Request-Id` echo/generate ทุก response; ไม่มี stack trace/รายละเอียดภายในหลุด

- [x] **Database connection pool (SQLite แทน PostgreSQL)** — ใช้ `sql.sqlite.Open` พร้อม options
  - `BANK_SQLITE_READERS` (default 4) และ `BANK_SQLITE_BUSY_MS` (default 5000) ผ่าน `sql.sqlite.OpenOptions`
  - WAL + `foreign_keys = ON` + prepared-statement cache + `busy_ms`
  - `/health` ตรวจ readiness ด้วย `HealthProbe.ping()` (`SELECT 1`)

- [x] **SQL transaction** — entity write + audit row ใน transaction เดียว
  - `WriteStore` (`create_donor` / `record_donation` / `create_request`) ใช้ `sql.tx_write` (`BEGIN IMMEDIATE`)
  - ถ้า insert audit ไม่สำเร็จ entity จะ rollback (มี test ยืนยัน)

- [x] **Database migration** — forward-only migrations สำหรับ SQLite
  - v1: `donors`, `donations`, `blood_requests`
  - v2: `audit_logs` + indexes (`idx_donations_donor_id`, `idx_blood_requests_created_at`,
    `idx_audit_logs_entity`, `idx_audit_logs_created_at`)
  - `sql.migrate(...)` ตอน startup

- [x] **Pagination** — `limit`/`offset` + metadata
  - `GET /api/donors`, `GET /api/blood/requests`, `GET /api/audit-logs`
  - envelope `{items, total, limit, offset}`; default limit 20, max 100, offset ≥ 0; invalid → `400`

- [x] **Structured logging** — JSON log ต่อบรรทัดทาง stderr
  - `Logger` port + `JsonLogger` (`std.json.encode` + `Stdio.eprintln`)
  - `RequestLogWrap` อยู่ outermost และ log **ทุก request/response** (รวม 401/403/404/429):
    - `http_request` (ตอนเข้า): `ts_ms, level, event, request_id, method, path, query, status=0,
      latency_ms=0, actor, content_type, bytes, user_agent, message`
    - `http_response` (ตอนออก): `status, latency_ms, content_type, bytes` + ข้อมูล request เดิม;
      `level` เป็น `error` (≥500), `warn` (≥400), หรือ `info`
  - ไม่ log body (กันข้อมูลผู้บริจาค/ผู้ป่วยรั่ว) — บันทึกแค่ขนาดกับ content type
  - echo/generate `X-Request-Id`; lifecycle log `server_start`/`server_stop`

- [x] **Rate limiting** — in-memory per-actor fixed window (`RateLimitWrap` + `Shared<Mutex<Vec<...>>>`)
  - เกิน limit → `429 {"code":"rate_limited",...}` + `Retry-After` + `X-RateLimit-*`
  - reset ตาม window (`BANK_RATE_LIMIT_WINDOW_MS`), actor ต่างๆ แยก bucket กัน, public paths ยกเว้น

- [x] **Authentication / Authorization** — API key Bearer หรือ `X-API-Key`
  - `AuthService` + `AuthLive`; admin/readonly roles; public `/health`, `/docs`, `/docs/openapi.json`
  - `401` + `WWW-Authenticate: Bearer` สำหรับ key หาย/ผิด, `403` เมื่อ readonly เขียน
  - config ผ่าน `BANK_API_KEYS` (`token:actor:role`); dev keys เป็นค่า default สำหรับ local เท่านั้น

- [x] **Audit logging** — ตาราง `audit_logs` + `AuditRepository`
  - บันทึก `actor` (จาก API key), `action`, `entity`, `entity_id`, `details`, `created_at`
  - เขียนพร้อม entity ใน transaction เดียว; query ผ่าน `GET /api/audit-logs` (paginated)

- [x] **Graceful Shutdown** — `http.listen_on` + `std.sys.Signals.open([.Int, .Term])` + `http.serve_on_signals(...)`
  - drain request ที่ค้าง (default 5 วินาทีผ่าน `ServeOptions.drain_ms`) แล้ว log `server_stop`
  - ปิด listener/signals ผ่าน `defer`; มี test inject `.Term` ผ่าน `Signals.Test`

- [x] **Container / Docker Compose** — `Dockerfile` (runtime Ubuntu 24.04, non-root uid 10001,
  read-only rootfs + tmpfs `/tmp`, volume `/data` สำหรับ SQLite, `HEALTHCHECK` ผ่าน bash `/dev/tcp`)
  และ `compose.yaml` (publish `${BANK_HOST_PORT:-8081}` → container `8080`, env ครบ, restart unless-stopped)
  - `BANK_API_HOST` (default `127.0.0.1`; container ใช้ `0.0.0.0`) เลือก bind address ผ่าน `http.listen_on`
  - build binary ด้วย `make docker-build` (`blood build --release -o dist/bank-api`) แล้ว `docker compose build`
  - smoke test แล้ว: `docker compose up -d` → `/health` 200, `/docs` 200, ไม่มี key → 401,
    admin key สร้าง donor → 201, healthcheck เป็น `healthy`, log JSON ออกทาง stderr
  - `migrations/001_init.sql` + `migrations/002_audit_logs.sql` mirror runtime migrations
    (มี test `migrations_tests.blood` ตรวจความสอดคล้อง)

- [x] **Cloudflare Worker** — `worker/` เป็น JS delivery adapter + D1 (`bank-api-db`, binding `DB`)
  - Blood native binary รันบน Workers ไม่ได้ และ wasm32 build link ไม่ผ่าน (WASI/SQLite) จึง mirror
    contract เดิมทั้งหมด: routes, auth/roles, validation, error envelope, pagination,
    audit + entity ใน D1 `batch()` transaction, rate limit, log `http_request`/`http_response`
  - `wrangler.toml` (Worker `bank-api`), `schema.sql` (idempotent, mirror `migrations/*`),
    `src/openapi.js` (spec จาก `BankApi.Http.contract().openapi()`), `worker/README.md`
  - Makefile targets: `worker-schema`, `worker-deploy`, `worker-deploy-temp`, `worker-dev`
  - deploy temporary preview + smoke test ผ่าน: `/health`, `/docs`, `/docs/openapi.json`, 401/403/404/405,
    400/422, donor/donation/request/inventory/audit, `X-Request-Id` + 2 JSON log records ต่อ request
  - ข้อจำกัด: rate limit per-isolate (in-memory), temp preview account ต้อง claim ภายใน 60 นาที,
    logs ไป Workers Logs (`wrangler tail`) ไม่ใช่ stderr
