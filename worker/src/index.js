// Cloudflare Worker adapter for the Blood Bank API.
//
// The Blood server is a native binary (HTTP + SQLite); Cloudflare Workers run JavaScript/WASM
// isolates. This adapter mirrors the same contract, middleware order (auth, rate limit, JSON
// error envelope, structured request/response logs) and D1-backed persistence. See worker/README.md.

import { OPENAPI } from "./openapi.js";

const BLOOD_TYPES = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"];
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const JSON_CONTENT_TYPE = "application/json";
const HTML_CONTENT_TYPE = "text/html; charset=utf-8";
const SPEC_CONTENT_TYPE = "application/json; charset=utf-8";
const DEFAULT_KEYS = "dev-api-key:dev-admin:admin,dev-readonly-key:dev-readonly:readonly";

const encoder = new TextEncoder();
let requestCounter = 0;
const rateWindows = new Map();

// ── Configuration ───────────────────────────────────────────────────────────

function parseU64Or(raw, fallback) {
  if (typeof raw !== "string" || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  if (!/^\+?\d+$/.test(trimmed)) return fallback;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) return fallback;
  return value;
}

function parseApiKeys(raw) {
  const keys = [];
  for (const entry of raw.split(",")) {
    const item = entry.trim();
    if (item === "") continue;
    const parts = item.split(":");
    const token = (parts[0] ?? "").trim();
    if (token === "") continue;
    const actorRaw = parts.length >= 2 ? (parts[1] ?? "").trim() : "";
    const actor = actorRaw === "" ? "api-key" : actorRaw;
    const roleRaw = parts.length >= 3 ? (parts[2] ?? "").trim() : "admin";
    let role;
    if (roleRaw === "readonly" || roleRaw === "read-only") role = "readonly";
    else if (roleRaw === "admin" || roleRaw === "") role = "admin";
    else continue;
    keys.push({ token, actor, role });
  }
  return keys;
}

function loadConfig(env) {
  const rawKeys = typeof env.BANK_API_KEYS === "string" ? env.BANK_API_KEYS : DEFAULT_KEYS;
  const rateMaxRaw = parseU64Or(env.BANK_RATE_LIMIT_MAX, 100);
  const rateWindowRaw = parseU64Or(env.BANK_RATE_LIMIT_WINDOW_MS, 60000);
  return {
    keys: parseApiKeys(rawKeys),
    rateLimitMax: rateMaxRaw === 0 ? 1 : rateMaxRaw,
    rateLimitWindowMs: rateWindowRaw === 0 ? 1 : rateWindowRaw,
  };
}

// ── Auth (mirrors src/api/auth.blood) ───────────────────────────────────────

function isPublicPath(path) {
  return path === "/health" || path === "/docs" || path.startsWith("/docs/");
}

function isWriteMethod(method) {
  return method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
}

function credential(headers) {
  const authorization = headers.get("Authorization");
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match) {
      const token = match[1].trim();
      if (token !== "") return token;
    }
  }
  const apiKey = headers.get("X-API-Key");
  if (apiKey && apiKey.length > 0) return apiKey;
  return null;
}

function findKey(keys, token) {
  for (const key of keys) {
    if (key.token === token) return key;
  }
  return null;
}

function actorFor(config, headers) {
  const token = credential(headers);
  if (token === null) return "anonymous";
  const key = findKey(config.keys, token);
  return key ? key.actor : "anonymous";
}

function unauthorized() {
  return errorJson(401, "unauthorized", "missing or invalid API key", {
    "WWW-Authenticate": 'Bearer realm="blood-bank-api"',
  });
}

function authorize(config, method, path, headers) {
  if (isPublicPath(path)) return null;
  const token = credential(headers);
  if (token === null) return unauthorized();
  const key = findKey(config.keys, token);
  if (!key) return unauthorized();
  if (key.role === "readonly" && isWriteMethod(method)) {
    return errorJson(403, "forbidden", "read-only API key cannot modify resources");
  }
  return null;
}

// ── Rate limit (per-actor fixed window, mirrors RateLimitWrap) ──────────────

function consumeRateLimit(config, actor) {
  const now = Date.now();
  let entry = rateWindows.get(actor);
  let start = now;
  let used = 0;
  if (entry && now >= entry.start && now - entry.start < config.rateLimitWindowMs) {
    start = entry.start;
    used = entry.count;
  }
  const allowed = used < config.rateLimitMax;
  const newCount = allowed ? used + 1 : used;
  if (entry) {
    entry.start = start;
    entry.count = newCount;
  } else if (allowed) {
    entry = { start, count: newCount };
    rateWindows.set(actor, entry);
  }
  const remaining = newCount >= config.rateLimitMax ? 0 : config.rateLimitMax - newCount;
  let retryAfter = 0;
  if (!allowed) {
    const elapsed = now >= start ? now - start : 0;
    const left = config.rateLimitWindowMs > elapsed ? config.rateLimitWindowMs - elapsed : 1;
    retryAfter = Math.max(1, Math.ceil(left / 1000));
  }
  return {
    allowed,
    remaining,
    retryAfter,
    reset: Math.floor((start + config.rateLimitWindowMs) / 1000),
    headers: {
      "X-RateLimit-Limit": String(config.rateLimitMax),
      "X-RateLimit-Remaining": String(remaining),
      "X-RateLimit-Reset": String(Math.floor((start + config.rateLimitWindowMs) / 1000)),
    },
  };
}

// ── Structured logging (mirrors LogRecord / RequestLogWrap) ─────────────────

function logRecord(record) {
  const line = JSON.stringify(record);
  if (record.level === "error") console.error(line);
  else if (record.level === "warn") console.warn(line);
  else console.log(line);
}

function emptyRecord(tsMs, level, event, fields) {
  return {
    ts_ms: tsMs,
    level,
    event,
    request_id: fields.request_id,
    method: fields.method,
    path: fields.path,
    query: fields.query,
    status: fields.status,
    latency_ms: fields.latency_ms,
    actor: fields.actor,
    content_type: fields.content_type,
    bytes: fields.bytes,
    user_agent: fields.user_agent,
    message: fields.message ?? "",
  };
}

// ── Response helpers ────────────────────────────────────────────────────────

function byteLength(text) {
  return encoder.encode(text).byteLength;
}

function textResult(status, body, contentType, headers = {}) {
  return {
    response: new Response(body, {
      status,
      headers: { "Content-Type": contentType, ...headers },
    }),
    bytes: byteLength(body),
  };
}

function jsonResult(status, value, headers = {}) {
  const body = JSON.stringify(value);
  return textResult(status, body, JSON_CONTENT_TYPE, headers);
}

function errorJson(status, code, message, headers = {}) {
  return jsonResult(status, { code, message }, headers);
}

function badRequest() {
  return errorJson(400, "bad_request", "Bad Request");
}

function notFound() {
  return errorJson(404, "not_found", "Not Found");
}

function internalError() {
  return errorJson(500, "internal_server_error", "Internal Server Error");
}

// ── JSON body decoding (mirrors @http.body + deny_unknown_fields) ───────────

function decodeBody(rawBytes, fields) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
  } catch {
    return { error: errorJson(422, "unprocessable_content", "invalid JSON: malformed UTF-8") };
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return {
      error: errorJson(422, "unprocessable_content", `invalid JSON: ${String(err.message || "parse error")}`),
    };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { error: errorJson(422, "unprocessable_content", "invalid JSON: expected object") };
  }
  for (const key of Object.keys(value)) {
    if (!Object.prototype.hasOwnProperty.call(fields, key)) {
      return {
        error: errorJson(422, "unprocessable_content", `unknown field \`${key}\``),
      };
    }
  }
  const out = {};
  for (const [name, spec] of Object.entries(fields)) {
    const present = Object.prototype.hasOwnProperty.call(value, name);
    if (!present) {
      if (spec.required) {
        return {
          error: errorJson(422, "unprocessable_content", `missing field \`${name}\``),
        };
      }
      out[name] = spec.default;
      continue;
    }
    const raw = value[name];
    if (spec.type === "str") {
      if (typeof raw !== "string") {
        return {
          error: errorJson(422, "unprocessable_content", `invalid JSON in field \`${name}\`: expected string`),
        };
      }
      out[name] = raw;
    } else {
      if (typeof raw !== "number" || !Number.isInteger(raw) || !Number.isSafeInteger(raw)) {
        return {
          error: errorJson(422, "unprocessable_content", `invalid JSON in field \`${name}\`: expected integer`),
        };
      }
      out[name] = raw;
    }
  }
  return { value: out };
}

const DONOR_BODY = {
  name: { type: "str", required: true },
  blood_type: { type: "str", required: true },
  phone: { type: "str", required: false, default: "" },
};

const DONATION_BODY = {
  donor_id: { type: "i64", required: true },
  units: { type: "i64", required: true },
};

const BLOOD_REQUEST_BODY = {
  patient_name: { type: "str", required: true },
  blood_type: { type: "str", required: true },
  units: { type: "i64", required: true },
};

// ── Domain rules (mirror src/domain) ────────────────────────────────────────

function byteLen(text) {
  return encoder.encode(text).byteLength;
}

function isBloodType(value) {
  return BLOOD_TYPES.includes(value);
}

function validationError() {
  return badRequest();
}

function validateNewDonor(input) {
  const name = input.name.trim();
  if (name === "" || byteLen(name) > 200) return { error: validationError() };
  const bloodType = input.blood_type.trim();
  if (!isBloodType(bloodType)) return { error: validationError() };
  const phone = input.phone.trim();
  if (byteLen(phone) > 32) return { error: validationError() };
  for (let i = 0; i < phone.length; i += 1) {
    const ch = phone[i];
    const ok =
      (ch >= "0" && ch <= "9") || ch === "+" || ch === "-" || ch === " " || ch === "(" || ch === ")";
    if (!ok) return { error: validationError() };
  }
  return { value: { name, blood_type: bloodType, phone } };
}

function validateNewDonation(input) {
  if (input.units <= 0) return validationError();
  return null;
}

function validateNewBloodRequest(input) {
  const patientName = input.patient_name.trim();
  if (patientName === "" || byteLen(patientName) > 200) return { error: validationError() };
  const bloodType = input.blood_type.trim();
  if (!isBloodType(bloodType)) return { error: validationError() };
  if (input.units <= 0) return { error: validationError() };
  return { value: { patient_name: patientName, blood_type: bloodType, units: input.units } };
}

function queryParam(url, name) {
  const values = url.searchParams.getAll(name);
  return values.length > 0 ? values[values.length - 1] : null;
}

function parseOptionalI64(url, name) {
  const raw = queryParam(url, name);
  if (raw === null) return { ok: true, value: null };
  if (!/^[+-]?\d+$/.test(raw)) return { ok: false };
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) return { ok: false };
  return { ok: true, value };
}

function resolvePage(url) {
  const limitParsed = parseOptionalI64(url, "limit");
  const offsetParsed = parseOptionalI64(url, "offset");
  if (!limitParsed.ok || !offsetParsed.ok) return { error: badRequest() };
  const limit = limitParsed.value === null ? DEFAULT_LIMIT : limitParsed.value;
  const offset = offsetParsed.value === null ? 0 : offsetParsed.value;
  if (limit <= 0 || limit > MAX_LIMIT) return { error: badRequest() };
  if (offset < 0) return { error: badRequest() };
  return { value: { limit, offset } };
}

// ── D1 repositories (mirror src/repositories/repositories.blood) ────────────

async function countRows(db, table) {
  const row = await db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).first();
  return Number(row ? row.total : 0);
}

function donorDto(row) {
  return { id: Number(row.id), name: row.name, blood_type: row.blood_type, phone: row.phone };
}

function donationDto(row) {
  return {
    id: Number(row.id),
    donor_id: Number(row.donor_id),
    units: Number(row.units),
    created_at: row.created_at,
  };
}

function requestDto(row) {
  return {
    id: Number(row.id),
    patient_name: row.patient_name,
    blood_type: row.blood_type,
    units: Number(row.units),
    status: row.status,
    created_at: row.created_at,
  };
}

function auditDto(row) {
  return {
    id: Number(row.id),
    actor: row.actor,
    action: row.action,
    entity: row.entity,
    entity_id: Number(row.entity_id),
    details: row.details,
    created_at: row.created_at,
  };
}

// Entity write + audit insert in one D1 batch (transactional). `last_insert_rowid()` refers to
// the row inserted by the first statement of the batch.
async function writeWithAudit(db, insertSql, insertParams, audit) {
  const insert = db.prepare(insertSql).bind(...insertParams);
  const auditInsert = db
    .prepare(
      "INSERT INTO audit_logs(actor, action, entity, entity_id, details) VALUES(?, ?, ?, last_insert_rowid(), ?)",
    )
    .bind(audit.actor, audit.action, audit.entity, audit.details);
  const results = await db.batch([insert, auditInsert]);
  return results[0].results[0];
}

const WriteStore = {
  async createDonor(db, input, audit) {
    const row = await writeWithAudit(
      db,
      "INSERT INTO donors(name, blood_type, phone) VALUES(?, ?, ?) RETURNING id, name, blood_type, phone",
      [input.name, input.blood_type, input.phone],
      audit,
    );
    return donorDto(row);
  },

  async recordDonation(db, input, audit) {
    const row = await writeWithAudit(
      db,
      "INSERT INTO donations(donor_id, units) VALUES(?, ?) RETURNING id, donor_id, units, created_at",
      [input.donor_id, input.units],
      audit,
    );
    return donationDto(row);
  },

  async createRequest(db, input, audit) {
    const row = await writeWithAudit(
      db,
      "INSERT INTO blood_requests(patient_name, blood_type, units) VALUES(?, ?, ?) RETURNING id, patient_name, blood_type, units, status, created_at",
      [input.patient_name, input.blood_type, input.units],
      audit,
    );
    return requestDto(row);
  },
};

// ── Application use cases (mirror src/services/bank_service.blood) ──────────

function effectiveActor(actor) {
  return actor === "" ? "anonymous" : actor;
}

async function listDonors(db, url) {
  const page = resolvePage(url);
  if (page.error) return page.error;
  const rows = await db
    .prepare("SELECT id, name, blood_type, phone FROM donors ORDER BY id LIMIT ? OFFSET ?")
    .bind(page.value.limit, page.value.offset)
    .all();
  const total = await countRows(db, "donors");
  return jsonResult(200, {
    items: (rows.results || []).map(donorDto),
    total,
    limit: page.value.limit,
    offset: page.value.offset,
  });
}

async function createDonor(db, rawBody, actor) {
  const decoded = decodeBody(rawBody, DONOR_BODY);
  if (decoded.error) return decoded.error;
  const validated = validateNewDonor(decoded.value);
  if (validated.error) return validated.error;
  const input = validated.value;
  const audit = {
    actor: effectiveActor(actor),
    action: "donor.created",
    entity: "donor",
    details: `blood_type=${input.blood_type}`,
  };
  const created = await WriteStore.createDonor(db, input, audit);
  return jsonResult(201, created);
}

async function listInventory(db) {
  const rows = await db
    .prepare(
      "SELECT d.blood_type AS blood_type, COALESCE(SUM(dn.units), 0) AS units FROM donations dn JOIN donors d ON d.id = dn.donor_id GROUP BY d.blood_type",
    )
    .all();
  const stock = rows.results || [];
  const items = BLOOD_TYPES.map((bloodType) => {
    let units = 0;
    for (const row of stock) {
      if (row.blood_type === bloodType) units = Number(row.units);
    }
    return { blood_type: bloodType, units };
  });
  return jsonResult(200, items);
}

async function recordDonation(db, rawBody, actor) {
  const decoded = decodeBody(rawBody, DONATION_BODY);
  if (decoded.error) return decoded.error;
  const input = decoded.value;
  const invalid = validateNewDonation(input);
  if (invalid) return invalid;

  const donor = await db
    .prepare("SELECT id, name, blood_type, phone FROM donors WHERE id = ?")
    .bind(input.donor_id)
    .first();
  if (!donor) return errorJson(404, "not_found", "Not Found");

  const bloodType = donor.blood_type;
  const audit = {
    actor: effectiveActor(actor),
    action: "donation.recorded",
    entity: "donation",
    details: `donor_id=${input.donor_id};units=${input.units};blood_type=${bloodType}`,
  };
  const created = await WriteStore.recordDonation(db, input, audit);
  return jsonResult(201, created);
}

async function listRequests(db, url) {
  const page = resolvePage(url);
  if (page.error) return page.error;
  const rows = await db
    .prepare(
      "SELECT id, patient_name, blood_type, units, status, created_at FROM blood_requests ORDER BY id LIMIT ? OFFSET ?",
    )
    .bind(page.value.limit, page.value.offset)
    .all();
  const total = await countRows(db, "blood_requests");
  return jsonResult(200, {
    items: (rows.results || []).map(requestDto),
    total,
    limit: page.value.limit,
    offset: page.value.offset,
  });
}

async function createRequest(db, rawBody, actor) {
  const decoded = decodeBody(rawBody, BLOOD_REQUEST_BODY);
  if (decoded.error) return decoded.error;
  const validated = validateNewBloodRequest(decoded.value);
  if (validated.error) return validated.error;
  const input = validated.value;
  const audit = {
    actor: effectiveActor(actor),
    action: "blood_request.created",
    entity: "blood_request",
    details: `blood_type=${input.blood_type};units=${input.units}`,
  };
  const created = await WriteStore.createRequest(db, input, audit);
  return jsonResult(201, created);
}

async function listAuditLogs(db, url) {
  const page = resolvePage(url);
  if (page.error) return page.error;
  const rows = await db
    .prepare("SELECT id, actor, action, entity, entity_id, details, created_at FROM audit_logs ORDER BY id LIMIT ? OFFSET ?")
    .bind(page.value.limit, page.value.offset)
    .all();
  const total = await countRows(db, "audit_logs");
  return jsonResult(200, {
    items: (rows.results || []).map(auditDto),
    total,
    limit: page.value.limit,
    offset: page.value.offset,
  });
}

async function health(db) {
  try {
    await db.prepare("SELECT 1").first();
  } catch (err) {
    const message = err && err.message ? err.message : "database is not ready";
    return jsonResult(200, { status: "degraded", database: `unavailable: ${message}` });
  }
  return jsonResult(200, { status: "ok", database: "ok" });
}

// ── Docs (mirrors libs/swagger_ui with title "Blood Bank API") ──────────────

const SWAGGER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Blood Bank API</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5.36.0/swagger-ui.css">
</head>
<body>
<div id="swagger-ui"></div>
<script src="https://unpkg.com/swagger-ui-dist@5.36.0/swagger-ui-bundle.js" crossorigin></script>
<script>
window.onload = function () {
  window.ui = SwaggerUIBundle({
    url: "/docs/openapi.json",
    dom_id: "#swagger-ui",
    deepLinking: true,
    persistAuthorization: false,
    docExpansion: "list",
    presets: [SwaggerUIBundle.presets.apis],
    layout: "BaseLayout"
  });
};
</script>
</body>
</html>
`;

const OPENAPI_TEXT = JSON.stringify(OPENAPI);

function interceptDocs(path, method) {
  const isDocs = path === "/docs" || path === "/docs/";
  const isSpec = path === "/docs/openapi.json";
  if (!isDocs && !isSpec) return null;
  if (method !== "GET" && method !== "HEAD") {
    return errorJson(405, "method_not_allowed", "Method Not Allowed", { Allow: "GET, HEAD" });
  }
  const body = isSpec ? OPENAPI_TEXT : SWAGGER_HTML;
  const contentType = isSpec ? SPEC_CONTENT_TYPE : HTML_CONTENT_TYPE;
  if (method === "HEAD") {
    return {
      response: new Response(null, {
        status: 200,
        headers: { "Content-Type": contentType, "Cache-Control": "no-store" },
      }),
      bytes: byteLength(body),
    };
  }
  return textResult(200, body, contentType, { "Cache-Control": "no-store" });
}

// ── Router (mirrors src/api/api.blood + JsonErrorWrap) ──────────────────────

const ALLOWED_METHODS = {
  "/health": ["GET"],
  "/api/donors": ["GET", "POST"],
  "/api/blood/inventory": ["GET"],
  "/api/blood/donations": ["POST"],
  "/api/blood/requests": ["GET", "POST"],
  "/api/audit-logs": ["GET"],
};

async function route(request, env, meta) {
  const { method, url, path, actor, rawBody } = meta;

  const docsAnswer = interceptDocs(path, method);
  if (docsAnswer) return docsAnswer;

  const allowed = ALLOWED_METHODS[path];
  if (!allowed) return notFound();
  if (!allowed.includes(method)) {
    return errorJson(405, "method_not_allowed", "Method Not Allowed", {
      Allow: allowed.join(", "),
    });
  }

  const db = env.DB;
  if (!db) return internalError();

  if (path === "/health") return health(db);
  if (path === "/api/donors") {
    if (method === "GET") return listDonors(db, url);
    return createDonor(db, rawBody, actor);
  }
  if (path === "/api/blood/inventory") return listInventory(db);
  if (path === "/api/blood/donations") return recordDonation(db, rawBody, actor);
  if (path === "/api/blood/requests") {
    if (method === "GET") return listRequests(db, url);
    return createRequest(db, rawBody, actor);
  }
  if (path === "/api/audit-logs") return listAuditLogs(db, url);
  return notFound();
}

function addHeaders(result, headers) {
  for (const [name, value] of Object.entries(headers)) {
    result.response.headers.set(name, value);
  }
  return result;
}

async function dispatch(request, env, config, path, method, url, actor, rawBody) {
  let rateHeaders = null;
  if (!isPublicPath(path)) {
    const rate = consumeRateLimit(config, actor);
    if (!rate.allowed) {
      return errorJson(429, "rate_limited", "too many requests", {
        ...rate.headers,
        "Retry-After": String(rate.retryAfter),
      });
    }
    rateHeaders = rate.headers;
    const rejection = authorize(config, method, path, request.headers);
    if (rejection) {
      return rateHeaders ? addHeaders(rejection, rateHeaders) : rejection;
    }
  }

  let result;
  try {
    result = await route(request, env, { method, url, path, actor, rawBody });
  } catch {
    result = internalError();
  }
  if (rateHeaders) addHeaders(result, rateHeaders);
  return result;
}

// ── Worker entry ────────────────────────────────────────────────────────────

export default {
  async fetch(request, env) {
    const startedHr = performance.now();
    const requestTs = Date.now();
    const method = request.method.toUpperCase();
    const url = new URL(request.url);
    const path = url.pathname;
    const query = url.search.startsWith("?") ? url.search.slice(1) : "";

    const config = loadConfig(env);
    const actor = actorFor(config, request.headers);
    const providedId = request.headers.get("X-Request-Id");
    const requestId = providedId && providedId.length > 0 ? providedId : `req-${(requestCounter += 1)}`;
    const requestContentType = request.headers.get("Content-Type") || "";
    const userAgent = request.headers.get("User-Agent") || "";

    let rawBody = new Uint8Array(0);
    try {
      rawBody = new Uint8Array(await request.arrayBuffer());
    } catch {
      rawBody = new Uint8Array(0);
    }

    logRecord(
      emptyRecord(requestTs, "info", "http_request", {
        request_id: requestId,
        method,
        path,
        query,
        status: 0,
        latency_ms: 0,
        actor,
        content_type: requestContentType,
        bytes: rawBody.byteLength,
        user_agent: userAgent,
      }),
    );

    const result = await dispatch(request, env, config, path, method, url, actor, rawBody);
    const elapsedMs = Math.max(0, Math.floor(performance.now() - startedHr));
    const responseTs = Date.now();
    const status = result.response.status;
    const level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
    const contentType = result.response.headers.get("Content-Type") || "";

    logRecord(
      emptyRecord(responseTs, level, "http_response", {
        request_id: requestId,
        method,
        path,
        query,
        status,
        latency_ms: elapsedMs,
        actor,
        content_type: contentType,
        bytes: result.bytes,
        user_agent: userAgent,
      }),
    );

    result.response.headers.set("X-Request-Id", requestId);
    return result.response;
  },
};
