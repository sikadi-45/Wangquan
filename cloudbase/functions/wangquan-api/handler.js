"use strict";

const crypto = require("node:crypto");
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

const SERVICE_NAME = "wangquan-cloudbase";
const SERVICE_VERSION = 1;
const SYNC_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const SYNC_BODY_LENGTH = 24;
const SYNC_CODE_PATTERN = /^WQ(?:-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}){6}$/;
const EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,80}$/;
const REVIEW_FIELDS = Object.freeze([
  "lexemeKey",
  "ts",
  "rating",
  "elapsedMs",
  "queueType",
  "paramVersion",
]);
const SETTING_FIELDS = Object.freeze(["key", "value", "updatedAt"]);
const AI_CACHE_FIELDS = Object.freeze(["key", "value", "ts"]);
const AI_CACHE_PREFIXES = Object.freeze(["memory-hook:", "origin-explanation:"]);
const MAX_EVENTS_BODY_BYTES = 1_000_000;
const MAX_EVENTS_PER_BATCH = 200;
const MAX_EVENT_PAGE = 500;
const DEFAULT_EVENT_PAGE = 200;

const CORS_HEADERS = Object.freeze({
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Max-Age": "600",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
});

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

function responseHeaders(extraHeaders = {}) {
  return {
    ...CORS_HEADERS,
    ...extraHeaders,
    "Content-Type": "application/json; charset=utf-8",
  };
}

function response(status, payload, extraHeaders = {}) {
  return {
    statusCode: status,
    headers: responseHeaders(extraHeaders),
    body: status === 204 ? "" : JSON.stringify(payload),
  };
}

function errorResponse(status, code, message, extraHeaders = {}) {
  return response(status, { error: { code, message } }, extraHeaders);
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactFields(value, fields) {
  const keys = Object.keys(value);
  return keys.length === fields.length && keys.every((key) => fields.includes(key));
}

function isNonEmptyString(value, maxLength) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;
}

function isStringWithin(value, maxLength) {
  return typeof value === "string" && value.length <= maxLength;
}

function isNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function canonicalizeSyncCode(value) {
  if (typeof value !== "string") return null;
  const compact = value.toUpperCase().replace(/[\s-]+/g, "");
  if (!compact.startsWith("WQ") || compact.length !== 2 + SYNC_BODY_LENGTH) return null;
  const body = compact.slice(2);
  for (const character of body) {
    if (!SYNC_ALPHABET.includes(character)) return null;
  }
  const canonical = `WQ-${body.match(/.{4}/g).join("-")}`;
  return SYNC_CODE_PATTERN.test(canonical) ? canonical : null;
}

function generateSyncCode(randomBytes = crypto.randomBytes) {
  const bytes = randomBytes(15);
  let body = "";
  for (let characterIndex = 0; characterIndex < SYNC_BODY_LENGTH; characterIndex += 1) {
    let value = 0;
    for (let bit = 0; bit < 5; bit += 1) {
      const bitIndex = characterIndex * 5 + bit;
      value = (value << 1) | ((bytes[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1);
    }
    body += SYNC_ALPHABET[value];
  }
  return `WQ-${body.match(/.{4}/g).join("-")}`;
}

function sha256Hex(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    if (Array.isArray(value)) return value.length ? String(value[0]) : "";
    return value === undefined || value === null ? "" : String(value);
  }
  return "";
}

function isSensitiveSettingKey(key) {
  const compact = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (/^(?:api.?key|sync)/i.test(key)) return true;
  if (compact === "aiserviceconfig" || compact.includes("apikey")) return true;
  if (
    compact.includes("secret") ||
    compact.includes("credential") ||
    compact.includes("password") ||
    compact.includes("passphrase")
  ) {
    return true;
  }
  const mentionsSync = /sync|pair|cloud|remote|device/.test(compact);
  if (!mentionsSync) return false;
  return /code|token|key|auth|seed|config|space|info|data|state/.test(compact);
}

function normalizeReviewData(data) {
  if (!hasExactFields(data, REVIEW_FIELDS)) return null;
  const { lexemeKey, ts, rating, elapsedMs, queueType, paramVersion } = data;
  if (!isNonEmptyString(lexemeKey, 120)) return null;
  if (!Number.isSafeInteger(ts) || ts <= 0) return null;
  if (!Number.isSafeInteger(rating) || rating < 1 || rating > 4) return null;
  if (!Number.isSafeInteger(elapsedMs) || elapsedMs < 0 || elapsedMs > 86_400_000) return null;
  if (!isNonEmptyString(queueType, 30)) return null;
  if (!isNonEmptyString(paramVersion, 100)) return null;
  return { lexemeKey, ts, rating, elapsedMs, queueType, paramVersion };
}

function normalizeSettingData(data) {
  if (!hasExactFields(data, SETTING_FIELDS)) return null;
  const { key, value, updatedAt } = data;
  if (!isNonEmptyString(key, 80) || isSensitiveSettingKey(key)) return null;
  if (!isStringWithin(value, 10_000)) return null;
  if (!isNonNegativeSafeInteger(updatedAt)) return null;
  return { key, value, updatedAt };
}

function normalizeAiCacheData(data) {
  if (!hasExactFields(data, AI_CACHE_FIELDS)) return null;
  const { key, value, ts } = data;
  if (!isStringWithin(key, 200)) return null;
  if (!AI_CACHE_PREFIXES.some((candidate) => key.startsWith(candidate))) return null;
  if (!isStringWithin(value, 8000)) return null;
  if (!isNonNegativeSafeInteger(ts)) return null;
  return { key, value, ts };
}

function normalizeSyncEvent(event) {
  if (!isPlainObject(event)) return null;
  const { id, kind, data, clientTs } = event;
  if (typeof id !== "string" || !EVENT_ID_PATTERN.test(id)) return null;
  if (!Number.isSafeInteger(clientTs) || clientTs < 0) return null;
  if (!isPlainObject(data)) return null;

  let normalizedData;
  if (kind === "review") normalizedData = normalizeReviewData(data);
  else if (kind === "setting") normalizedData = normalizeSettingData(data);
  else if (kind === "ai_cache") normalizedData = normalizeAiCacheData(data);
  else return null;
  if (!normalizedData) return null;

  return { id, kind, data: normalizedData, clientTs };
}

function parseQueryValue(query, name, fallback) {
  const raw = query?.get?.(name) ?? null;
  if (raw === null) return fallback;
  return raw;
}

function parseAfterParam(query) {
  const raw = parseQueryValue(query, "after", null);
  if (raw === null) return 0;
  if (!/^\d+$/.test(raw)) throw new HttpError(400, "INVALID_QUERY", "after 必须是非负整数。");
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new HttpError(400, "INVALID_QUERY", "after 超出可用范围。");
  return value;
}

function parseLimitParam(query) {
  const raw = parseQueryValue(query, "limit", null);
  if (raw === null) return DEFAULT_EVENT_PAGE;
  if (!/^\d+$/.test(raw)) throw new HttpError(400, "INVALID_QUERY", "limit 必须是正整数。");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new HttpError(400, "INVALID_QUERY", "limit 必须是正整数。");
  }
  return Math.min(value, MAX_EVENT_PAGE);
}

function queryParams(event) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(event.queryStringParameters || {})) {
    if (value !== undefined && value !== null) params.append(key, String(value));
  }
  return params;
}

function readBody(event, maxBytes) {
  const raw = event.body;
  if (raw === null || raw === undefined) return null;
  let bytes;
  if (event.isBase64Encoded === true) bytes = Buffer.from(String(raw), "base64");
  else bytes = Buffer.from(String(raw), "utf8");
  if (bytes.length > maxBytes) throw new HttpError(413, "PAYLOAD_TOO_LARGE", "请求内容过大。");
  try {
    return JSON.parse(utf8Decoder.decode(bytes));
  } catch {
    throw new HttpError(400, "INVALID_REQUEST_BODY", "请求体必须是有效的 JSON。");
  }
}

function requestPath(event) {
  let value = event.path || event.requestContext?.path || "/";
  if (typeof value !== "string") value = "/";
  value = value.split("?")[0] || "/";
  try {
    value = decodeURIComponent(value);
  } catch {
    // Keep the raw path; it will fall through to the 404 handler.
  }
  value = `/${value}`.replace(/\/+/g, "/");
  if (value === "/api" || value.startsWith("/api/")) return value;
  if (value === "/") return "/";
  return `/api${value}`;
}

function parseStoredData(value) {
  if (typeof value === "string") return JSON.parse(value);
  if (isPlainObject(value)) return value;
  throw new Error("Stored event data is not a JSON object");
}

function createHandler({ db, now = () => Date.now(), logger = console } = {}) {
  if (!db) throw new TypeError("A database adapter is required");

  async function requireAuth(event) {
    const header = getHeader(event.headers, "authorization");
    if (!header) throw new HttpError(401, "UNAUTHORIZED", "同步码无效或尚未创建同步空间。");
    const match = /^Bearer[ \t]+(.+)$/i.exec(header.trim());
    const code = match ? canonicalizeSyncCode(match[1]) : null;
    if (!code) throw new HttpError(401, "UNAUTHORIZED", "同步码无效或尚未创建同步空间。");
    const spaceKey = sha256Hex(code);
    const exists = await db.hasSpace(spaceKey);
    if (!exists) throw new HttpError(401, "UNAUTHORIZED", "同步码无效或尚未创建同步空间。");
    return { spaceKey };
  }

  async function handleCreateSpace(event) {
    const createdAt = now();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const code = generateSyncCode();
      const inserted = await db.createSpace(sha256Hex(code), createdAt);
      if (inserted) return response(201, { code, createdAt });
    }
    throw new HttpError(500, "INTERNAL_ERROR", "创建同步空间失败，请稍后重试。");
  }

  async function handleListEvents(event, url) {
    const { spaceKey } = await requireAuth(event);
    const after = parseAfterParam(url);
    const limit = parseLimitParam(url);
    const rows = await db.listEvents(spaceKey, after, limit + 1);
    const safeRows = Array.isArray(rows) ? rows : [];
    const hasMore = safeRows.length > limit;
    const events = safeRows.slice(0, limit).map((row) => ({
      seq: Number(row.seq),
      id: String(row.eventId),
      kind: String(row.kind),
      data: parseStoredData(row.dataJson),
      clientTs: Number(row.clientTs),
    }));
    const cursor = events.length ? events[events.length - 1].seq : after;
    return response(200, { events, cursor, hasMore });
  }

  async function handleAddEvents(event) {
    const { spaceKey } = await requireAuth(event);
    const payload = readBody(event, MAX_EVENTS_BODY_BYTES);
    if (!isPlainObject(payload) || !Array.isArray(payload.events)) {
      throw new HttpError(400, "INVALID_EVENTS", "请求体必须包含 events 数组。");
    }
    const incoming = payload.events;
    if (incoming.length > MAX_EVENTS_PER_BATCH) {
      throw new HttpError(400, "INVALID_EVENTS", `单次最多提交 ${MAX_EVENTS_PER_BATCH} 条事件。`);
    }
    const normalized = [];
    for (let index = 0; index < incoming.length; index += 1) {
      const item = normalizeSyncEvent(incoming[index]);
      if (!item) throw new HttpError(400, "INVALID_EVENTS", `第 ${index + 1} 条事件格式不正确。`);
      normalized.push(item);
    }
    if (!normalized.length) return response(200, { accepted: 0, duplicates: 0 });

    const result = await db.addEvents(spaceKey, normalized, now());
    const accepted = Number.isInteger(result?.accepted) ? result.accepted : 0;
    return response(200, {
      accepted,
      duplicates: normalized.length - accepted,
    });
  }

  async function dispatch(event) {
    const method = String(event?.httpMethod || event?.method || "GET").toUpperCase();
    if (method === "OPTIONS") return response(204, null);
    const path = requestPath(event || {});

    if (path === "/api/health") {
      if (method !== "GET") {
        return errorResponse(405, "METHOD_NOT_ALLOWED", "此接口不支持该请求方法。", {
          Allow: "GET, OPTIONS",
        });
      }
      return response(200, { ok: true, service: SERVICE_NAME, version: SERVICE_VERSION });
    }
    if (path === "/api/sync/spaces") {
      if (method !== "POST") {
        return errorResponse(405, "METHOD_NOT_ALLOWED", "此接口不支持该请求方法。", {
          Allow: "POST, OPTIONS",
        });
      }
      return handleCreateSpace(event);
    }
    if (path === "/api/sync/events") {
      if (method === "GET") return handleListEvents(event, queryParams(event));
      if (method === "POST") return handleAddEvents(event);
      return errorResponse(405, "METHOD_NOT_ALLOWED", "此接口不支持该请求方法。", {
        Allow: "GET, POST, OPTIONS",
      });
    }
    return errorResponse(404, "NOT_FOUND", "接口不存在。");
  }

  return async function main(event = {}) {
    try {
      return await dispatch(event);
    } catch (error) {
      if (error instanceof HttpError) {
        return errorResponse(error.status, error.code, error.message);
      }
      const code = error && typeof error === "object" ? String(error.code || error.name || "") : "";
      logger.error(`[wangquan-api] ${code.slice(0, 80) || "UNKNOWN"}`);
      return errorResponse(500, "INTERNAL_ERROR", "服务器暂时不可用，请稍后重试。");
    }
  };
}

module.exports = {
  HttpError,
  canonicalizeSyncCode,
  createHandler,
  generateSyncCode,
  isSensitiveSettingKey,
  normalizeSyncEvent,
};
