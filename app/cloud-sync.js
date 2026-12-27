// Client helpers for the optional 忘荃 cloud backend.
// The sync code is a bearer credential for one personal sync space. It is kept
// in this browser's localStorage, outside backups and outside the synced DB.

export const SYNC_CONFIG_KEY = "wangquan.sync.v1";

export class CloudSyncError extends Error {
  constructor(message, { status = 0, code = "CLOUD_SYNC_ERROR", cause = undefined } = {}) {
    super(message);
    this.name = "CloudSyncError";
    this.status = status;
    this.code = code;
    this.cause = cause;
  }
}

const SYNC_CODE_COMPACT = /^WQ[A-HJ-NP-Z2-9]{24}$/;

/** Accept spaces/hyphens/lowercase, return the canonical grouped form or "". */
export function normalizeSyncCode(value) {
  const compact = String(value ?? "")
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "");
  if (!SYNC_CODE_COMPACT.test(compact)) return "";
  return `WQ-${compact.slice(2).match(/.{4}/g).join("-")}`;
}

export function getCloudApiBase() {
  const configured = globalThis.WANGQUAN_CLOUD?.apiBase;
  const raw = String(configured || "").trim().replace(/\/+$/, "");
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol)) return "";
    return raw;
  } catch {
    return "";
  }
}

function storageAvailable() {
  try {
    return typeof localStorage !== "undefined" && localStorage !== null;
  } catch {
    return false;
  }
}

export function loadSyncConfig() {
  if (!storageAvailable()) return null;
  try {
    const raw = localStorage.getItem(SYNC_CONFIG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const code = normalizeSyncCode(parsed?.code);
    if (!code) return null;
    return {
      code,
      lastCursor: Number.isInteger(parsed.lastCursor) && parsed.lastCursor >= 0 ? parsed.lastCursor : 0,
      lastSyncedAt: Number.isFinite(parsed.lastSyncedAt) && parsed.lastSyncedAt >= 0 ? parsed.lastSyncedAt : 0,
    };
  } catch {
    return null;
  }
}

export function saveSyncConfig(config) {
  if (!storageAvailable()) return false;
  const code = normalizeSyncCode(config?.code);
  if (!code) return false;
  try {
    localStorage.setItem(
      SYNC_CONFIG_KEY,
      JSON.stringify({
        code,
        lastCursor: Number.isInteger(config.lastCursor) && config.lastCursor >= 0 ? config.lastCursor : 0,
        lastSyncedAt: Number.isFinite(config.lastSyncedAt) && config.lastSyncedAt >= 0 ? config.lastSyncedAt : 0,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export function clearSyncConfig() {
  if (!storageAvailable()) return;
  try {
    localStorage.removeItem(SYNC_CONFIG_KEY);
  } catch {
    // Private-mode quota failures are non-fatal; the in-memory state is cleared
    // separately by the app.
  }
}

export async function cloudRequest(
  path,
  {
    method = "GET",
    code = "",
    body = null,
    apiBase = getCloudApiBase(),
    fetchImpl = globalThis.fetch,
    timeoutMs = 30000,
  } = {},
) {
  if (!apiBase) {
    throw new CloudSyncError("云端服务地址尚未配置，请先完成部署。", { code: "CLOUD_NOT_CONFIGURED" });
  }
  if (typeof fetchImpl !== "function") {
    throw new CloudSyncError("当前环境不支持网络请求。", { code: "FETCH_UNAVAILABLE" });
  }
  const headers = { Accept: "application/json" };
  if (code) headers.Authorization = `Bearer ${code}`;
  if (body !== null) headers["Content-Type"] = "application/json";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(`${apiBase}${path}`, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    const aborted = error?.name === "AbortError";
    throw new CloudSyncError(
      aborted ? "连接云端服务超时，请检查网络后重试。" : "无法连接云端服务，请检查网络后重试。",
      { code: aborted ? "CLOUD_TIMEOUT" : "CLOUD_UNREACHABLE", cause: error },
    );
  } finally {
    clearTimeout(timer);
  }
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    // Non-JSON errors are reported with the HTTP status below.
  }
  if (!response.ok) {
    throw new CloudSyncError(
      payload?.error?.message || `云端服务请求失败（HTTP ${response.status}）。`,
      {
        status: response.status,
        code: payload?.error?.code || "CLOUD_HTTP_ERROR",
      },
    );
  }
  return payload;
}

export async function createSyncSpace(apiBase = getCloudApiBase(), fetchImpl = globalThis.fetch) {
  const result = await cloudRequest("/api/sync/spaces", { method: "POST", apiBase, fetchImpl });
  const code = normalizeSyncCode(result?.code);
  if (!code) throw new CloudSyncError("云端返回的同步码格式不正确。", { code: "INVALID_SYNC_CODE" });
  return { code, createdAt: Number(result?.createdAt) || Date.now() };
}

export async function pushSyncEvents(apiBase, code, events, fetchImpl = globalThis.fetch) {
  return cloudRequest("/api/sync/events", {
    method: "POST",
    code,
    apiBase,
    fetchImpl,
    body: { events },
    timeoutMs: 45000,
  });
}

export async function pullSyncEvents(apiBase, code, after = 0, limit = 200, fetchImpl = globalThis.fetch) {
  const cursor = Number.isInteger(after) && after >= 0 ? after : 0;
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 200));
  return cloudRequest(`/api/sync/events?after=${cursor}&limit=${safeLimit}`, {
    code,
    apiBase,
    fetchImpl,
    timeoutMs: 45000,
  });
}

export async function verifySyncCode(apiBase, code, fetchImpl = globalThis.fetch) {
  const normalized = normalizeSyncCode(code);
  if (!normalized) {
    throw new CloudSyncError("同步码格式不正确。", { code: "INVALID_SYNC_CODE" });
  }
  await pullSyncEvents(apiBase, normalized, 0, 1, fetchImpl);
  return normalized;
}
