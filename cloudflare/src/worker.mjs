import {
  AiServiceError,
  generateMemoryHook,
  generateOriginExplanation,
  normalizeText,
} from "../../scripts/ai-service.mjs";

const SERVICE_NAME = "wangquan-cloud";
const SERVICE_VERSION = 1;
const DEFAULT_AI_ALLOWED_HOSTS = "api.deepseek.com,api.openai.com";
const MAX_EVENTS_BODY_BYTES = 1_000_000;
const MAX_EVENTS_PER_BATCH = 200;
const MAX_AI_BODY_BYTES = 64 * 1024;
const MAX_EVENT_PAGE = 500;
const DEFAULT_EVENT_PAGE = 200;

const SYNC_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const SYNC_BODY_LENGTH = 24;
// Same character set as SYNC_ALPHABET: base32 without I, O, 0, and 1.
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
const utf8Encoder = new TextEncoder();

const CORS_HEADERS = Object.freeze({
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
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

function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: responseHeaders(extraHeaders),
  });
}

function errorResponse(status, code, message, extraHeaders = {}) {
  return jsonResponse(status, { error: { code, message } }, extraHeaders);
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

function generateSyncCode() {
  // 15 random bytes are 120 bits, which encode to exactly 24 base32 characters.
  const bytes = new Uint8Array(15);
  globalThis.crypto.getRandomValues(bytes);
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

async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", utf8Encoder.encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readLimitedBody(request, maxBytes) {
  const declaredLength = request.headers.get("Content-Length");
  if (declaredLength !== null) {
    const length = Number(declaredLength);
    if (Number.isFinite(length) && length > maxBytes) {
      throw new HttpError(413, "PAYLOAD_TOO_LARGE", "请求内容过大。");
    }
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", "请求内容过大。");
  }
  return bytes;
}

async function readJsonBody(request, maxBytes) {
  const bytes = await readLimitedBody(request, maxBytes);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new HttpError(400, "INVALID_REQUEST_BODY", "请求体必须是有效的 JSON。");
  }
}

/**
 * Returns only the hashed space identifier. The canonical code and the
 * Authorization header are never retained, returned, or logged.
 */
async function getAuth(request, env) {
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const match = /^Bearer[ \t]+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const code = canonicalizeSyncCode(match[1]);
  if (!code) return null;
  const spaceKey = await sha256Hex(code);
  const space = await env.DB.prepare("SELECT space_key FROM spaces WHERE space_key = ?")
    .bind(spaceKey)
    .first();
  return space ? { spaceKey } : null;
}

async function requireAuth(request, env) {
  const auth = await getAuth(request, env);
  if (!auth) {
    throw new HttpError(401, "UNAUTHORIZED", "同步码无效或尚未创建同步空间。");
  }
  return auth;
}

function isSensitiveSettingKey(key) {
  const compact = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  // Match the client's rule for API-key and sync settings, then also catch
  // prefixed/punctuated credential names and other local sync configuration.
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
  const prefix = AI_CACHE_PREFIXES.find((candidate) => key.startsWith(candidate));
  if (!prefix) return null;
  if (!isStringWithin(value, 8000)) return null;
  if (!isNonNegativeSafeInteger(ts)) return null;
  return { key, value, ts };
}

/** Validate one event and rebuild its data from the fields allowed for its kind. */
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

function parseAfterParam(searchParams) {
  const raw = searchParams.get("after");
  if (raw === null) return 0;
  if (!/^\d+$/.test(raw)) {
    throw new HttpError(400, "INVALID_QUERY", "after 必须是非负整数。");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new HttpError(400, "INVALID_QUERY", "after 超出可用范围。");
  }
  return value;
}

function parseLimitParam(searchParams) {
  const raw = searchParams.get("limit");
  if (raw === null) return DEFAULT_EVENT_PAGE;
  if (!/^\d+$/.test(raw)) {
    throw new HttpError(400, "INVALID_QUERY", "limit 必须是正整数。");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new HttpError(400, "INVALID_QUERY", "limit 必须是正整数。");
  }
  return Math.min(value, MAX_EVENT_PAGE);
}

function allowedAiHosts(env) {
  const configured =
    typeof env?.AI_ALLOWED_HOSTS === "string" ? env.AI_ALLOWED_HOSTS : DEFAULT_AI_ALLOWED_HOSTS;
  return new Set(
    configured
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
}

function validateAiConfig(config, env) {
  if (!isPlainObject(config) || config.enabled !== true) {
    throw new AiServiceError("AI 服务总开关未开启，请先在“数据与设置 → API 服务”中打开总开关。", {
      status: 403,
      code: "AI_DISABLED",
    });
  }

  const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
  if (!apiKey) throw new AiServiceError("缺少 API Key。", { code: "MISSING_API_KEY" });
  if (apiKey.length > 512) throw new AiServiceError("API Key 过长。", { code: "INVALID_API_KEY" });

  const model = normalizeText(config.model, 1000);
  if (!model) throw new AiServiceError("缺少模型名称。", { code: "MISSING_MODEL" });
  if (model.length > 100) throw new AiServiceError("模型名称过长。", { code: "INVALID_MODEL" });

  if (typeof config.baseUrl !== "string" || !config.baseUrl.trim()) {
    throw new AiServiceError("API 地址格式不正确。", { code: "INVALID_BASE_URL" });
  }
  const baseUrl = config.baseUrl.trim();
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new AiServiceError("API 地址格式不正确。", { code: "INVALID_BASE_URL" });
  }
  if (!allowedAiHosts(env).has(url.hostname.toLowerCase())) {
    throw new AiServiceError("该 API 地址不在允许的 AI 服务列表中，请使用受支持的服务地址。", {
      code: "AI_HOST_NOT_ALLOWED",
    });
  }
  if (url.protocol !== "https:") {
    throw new AiServiceError("API 地址必须使用 HTTPS。", { code: "INVALID_BASE_URL" });
  }

  // The remaining URL checks (credentials, query, hash) live in the shared
  // resolveChatEndpoint path used by the generators.
  return { enabled: true, apiKey, baseUrl, model };
}

function createUpstreamFetch(env) {
  const implementation =
    typeof env?.__testFetch === "function" ? env.__testFetch : globalThis.fetch?.bind(globalThis);
  if (typeof implementation !== "function") {
    throw new AiServiceError("当前环境不支持 fetch。", { status: 500 });
  }
  // The generators construct their own headers; the incoming sync Bearer token
  // is never part of init and is therefore never forwarded upstream.
  return (input, init = {}) => implementation(input, { ...init, redirect: "error" });
}

function aiErrorResponse(error) {
  const status =
    Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
  return errorResponse(
    status,
    error.code || "AI_SERVICE_ERROR",
    error.message || "AI 服务请求失败，请稍后重试。",
  );
}

function handleHealth() {
  return jsonResponse(200, {
    ok: true,
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
  });
}

async function handleCreateSpace(_request, env) {
  const createdAt = Date.now();
  // A hash collision would make the returned code point at an existing space,
  // so try a fresh code rather than returning an unusable one.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const code = generateSyncCode();
    const spaceKey = await sha256Hex(code);
    const result = await env.DB.prepare(
      "INSERT OR IGNORE INTO spaces (space_key, created_at) VALUES (?, ?)",
    )
      .bind(spaceKey, createdAt)
      .run();
    if (Number(result?.meta?.changes ?? 1) !== 0) {
      return jsonResponse(201, { code, createdAt });
    }
  }
  throw new HttpError(500, "INTERNAL_ERROR", "创建同步空间失败，请稍后重试。");
}

async function handleListEvents(request, env, url) {
  const { spaceKey } = await requireAuth(request, env);
  const after = parseAfterParam(url.searchParams);
  const limit = parseLimitParam(url.searchParams);
  const result = await env.DB.prepare(
    "SELECT seq, event_id, kind, data_json, client_ts FROM events " +
      "WHERE space_key = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
  )
    .bind(spaceKey, after, limit + 1)
    .all();
  const rows = Array.isArray(result?.results) ? result.results : [];
  const hasMore = rows.length > limit;
  const events = rows.slice(0, limit).map((row) => ({
    seq: Number(row.seq),
    id: String(row.event_id),
    kind: String(row.kind),
    data: JSON.parse(row.data_json),
    clientTs: Number(row.client_ts),
  }));
  const cursor = events.length ? events[events.length - 1].seq : after;
  return jsonResponse(200, { events, cursor, hasMore });
}

async function handleAddEvents(request, env) {
  const { spaceKey } = await requireAuth(request, env);
  const payload = await readJsonBody(request, MAX_EVENTS_BODY_BYTES);
  if (!isPlainObject(payload) || !Array.isArray(payload.events)) {
    throw new HttpError(400, "INVALID_EVENTS", "请求体必须包含 events 数组。");
  }
  const incoming = payload.events;
  if (incoming.length > MAX_EVENTS_PER_BATCH) {
    throw new HttpError(400, "INVALID_EVENTS", `单次最多提交 ${MAX_EVENTS_PER_BATCH} 条事件。`);
  }

  // Normalize the whole batch first so an invalid later event cannot leave
  // earlier events inserted.
  const normalized = [];
  for (let index = 0; index < incoming.length; index += 1) {
    const event = normalizeSyncEvent(incoming[index]);
    if (!event) {
      throw new HttpError(400, "INVALID_EVENTS", `第 ${index + 1} 条事件格式不正确。`);
    }
    normalized.push(event);
  }
  if (!normalized.length) {
    return jsonResponse(200, { accepted: 0, duplicates: 0 });
  }

  const receivedAt = Date.now();
  let accepted = 0;
  for (const event of normalized) {
    const result = await env.DB.prepare(
      "INSERT OR IGNORE INTO events " +
        "(space_key, event_id, kind, data_json, client_ts, received_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(spaceKey, event.id, event.kind, JSON.stringify(event.data), event.clientTs, receivedAt)
      .run();
    accepted += Number(result?.meta?.changes ?? 0);
  }
  return jsonResponse(200, { accepted, duplicates: normalized.length - accepted });
}

async function handleMemoryHook(request, env) {
  await requireAuth(request, env);
  const payload = await readJsonBody(request, MAX_AI_BODY_BYTES);
  if (!isPlainObject(payload)) {
    throw new HttpError(400, "INVALID_REQUEST_BODY", "请求体必须是 JSON 对象。");
  }
  const word = normalizeText(payload.word, 80);
  if (!word) throw new HttpError(400, "INVALID_REQUEST_BODY", "缺少单词。");

  const config = validateAiConfig(payload.config, env);
  const result = await generateMemoryHook({
    config,
    word,
    pos: normalizeText(payload.pos, 20),
    definitionCn: normalizeText(payload.definitionCn, 500),
    phonetic: normalizeText(payload.phonetic, 100),
    fetchImpl: createUpstreamFetch(env),
  });
  return jsonResponse(200, { memory_hook: result.memory_hook, model: result.model });
}

async function handleOriginExplanation(request, env) {
  await requireAuth(request, env);
  const payload = await readJsonBody(request, MAX_AI_BODY_BYTES);
  if (!isPlainObject(payload)) {
    throw new HttpError(400, "INVALID_REQUEST_BODY", "请求体必须是 JSON 对象。");
  }
  const word = normalizeText(payload.word, 80);
  if (!word) throw new HttpError(400, "INVALID_REQUEST_BODY", "缺少单词。");

  const chain = Array.isArray(payload.chain)
    ? payload.chain.filter((step) => step && typeof step === "object")
    : [];
  if (!chain.length) {
    throw new HttpError(
      400,
      "MISSING_ETYMOLOGY_CHAIN",
      "这个单词没有可用的词源链，暂时无法生成词源解释。",
    );
  }

  const config = validateAiConfig(payload.config, env);
  const result = await generateOriginExplanation({
    config,
    word,
    pos: normalizeText(payload.pos, 20),
    definitionCn: normalizeText(payload.definitionCn, 500),
    phonetic: normalizeText(payload.phonetic, 100),
    chain,
    fetchImpl: createUpstreamFetch(env),
  });
  return jsonResponse(200, { explanation: result.explanation, model: result.model });
}

const ROUTES = new Map([
  ["/api/health", { GET: handleHealth }],
  ["/api/sync/spaces", { POST: handleCreateSpace }],
  ["/api/sync/events", { GET: handleListEvents, POST: handleAddEvents }],
  ["/api/ai/memory-hook", { POST: handleMemoryHook }],
  ["/api/ai/origin-explanation", { POST: handleOriginExplanation }],
]);

async function dispatch(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: responseHeaders() });
  }
  const url = new URL(request.url);
  const handlers = ROUTES.get(url.pathname);
  if (!handlers) {
    return errorResponse(404, "NOT_FOUND", "接口不存在。");
  }
  if (!Object.hasOwn(handlers, request.method) || typeof handlers[request.method] !== "function") {
    return errorResponse(405, "METHOD_NOT_ALLOWED", "此接口不支持该请求方法。", {
      Allow: [...Object.keys(handlers), "OPTIONS"].join(", "),
    });
  }
  return handlers[request.method](request, env, url);
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await dispatch(request, env);
    } catch (error) {
      if (error instanceof HttpError) {
        return errorResponse(error.status, error.code, error.message);
      }
      if (error instanceof AiServiceError) return aiErrorResponse(error);
      // Deliberately omit error details: they may contain SQL, configuration,
      // or upstream request data. Logging is not required for this API.
      return errorResponse(500, "INTERNAL_ERROR", "服务器暂时不可用，请稍后重试。");
    }
  },
};
