// Worker API tests with a local sql.js-backed D1, mocked upstream fetch, and no
// network or HTTP server. Run from the repo root with:
//   node cloudflare/test/worker.test.mjs

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { test } from "node:test";
import initSqlJs from "sql.js";

import worker from "../src/worker.mjs";

const SQL = await initSqlJs();
const SCHEMA_SQL = fs.readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const WORKER_ORIGIN = "https://wangquan-cloud.test";
const DEFAULT_ALLOWED_HOSTS = "api.deepseek.com,api.openai.com";
const REVIEW_PARAM_VERSION = "ts-fsrs@6.0.1:FSRS-6:retention=0.9";
const MEMORY_HOOK_PREFIX = "memory-hook:";
const CANONICAL_CODE_PATTERN = /^WQ(?:-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}){6}$/;
const UNKNOWN_VALID_CODE = "WQ-AAAA-BBBB-CCCC-DDDD-EEEE-FFFF";

const REVIEW_DATA = Object.freeze({
  lexemeKey: "lexeme:abandon",
  ts: 1_767_000_000_001,
  rating: 3,
  elapsedMs: 1200,
  queueType: "review",
  paramVersion: REVIEW_PARAM_VERSION,
});
const SETTING_DATA = Object.freeze({
  key: "dailyNewWords",
  value: "40",
  updatedAt: 1_767_000_000_000,
});
const AI_CACHE_DATA = Object.freeze({
  key: `${MEMORY_HOOK_PREFIX}lexeme:abandon`,
  value: JSON.stringify({ memory_hook: "记忆钩子", model: "test-model" }),
  ts: 1_767_000_000_000,
});

let nextEventNumber = 0;

function nextEventId() {
  nextEventNumber += 1;
  return `evt_test_${String(nextEventNumber).padStart(6, "0")}`;
}

function reviewEvent({ id, kind, clientTs, data = {} } = {}) {
  return {
    id: id ?? nextEventId(),
    kind: kind ?? "review",
    clientTs: clientTs ?? 1_767_000_000_123,
    data: { ...REVIEW_DATA, ...data },
  };
}

function settingEvent({ id, kind, clientTs, data = {} } = {}) {
  return {
    id: id ?? nextEventId(),
    kind: kind ?? "setting",
    clientTs: clientTs ?? 1_767_000_000_124,
    data: { ...SETTING_DATA, ...data },
  };
}

function aiCacheEvent({ id, kind, clientTs, data = {} } = {}) {
  return {
    id: id ?? nextEventId(),
    kind: kind ?? "ai_cache",
    clientTs: clientTs ?? 1_767_000_000_125,
    data: { ...AI_CACHE_DATA, ...data },
  };
}

class TestStatement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...params) {
    return new TestStatement(this.db, this.sql, params);
  }

  #execute() {
    const statement = this.db.prepare(this.sql);
    try {
      if (this.params.length) statement.bind(this.params);
      const rows = [];
      while (statement.step()) rows.push(statement.getAsObject());
      return rows;
    } finally {
      statement.free();
    }
  }

  async run() {
    this.#execute();
    return {
      success: true,
      results: [],
      meta: { changes: this.db.getRowsModified() },
    };
  }

  async all() {
    return { success: true, results: this.#execute(), meta: { changes: 0 } };
  }

  async first(columnName) {
    const rows = this.#execute();
    if (!rows.length) return null;
    if (columnName === undefined) return rows[0];
    return Object.hasOwn(rows[0], columnName) ? rows[0][columnName] : null;
  }
}

class TestD1 {
  constructor(db) {
    this.db = db;
  }

  prepare(sql) {
    return new TestStatement(this.db, sql);
  }
}

function queryAll(db, sql, params = []) {
  const statement = db.prepare(sql);
  try {
    if (params.length) statement.bind(params);
    const rows = [];
    while (statement.step()) rows.push(statement.getAsObject());
    return rows;
  } finally {
    statement.free();
  }
}

function queryOne(db, sql, params = []) {
  return queryAll(db, sql, params)[0] ?? null;
}

function createHarness({ env = {}, fetchImpl } = {}) {
  const database = new SQL.Database();
  database.exec(SCHEMA_SQL);
  const testEnv = {
    DB: new TestD1(database),
    AI_ALLOWED_HOSTS: DEFAULT_ALLOWED_HOSTS,
    ...env,
  };
  if (fetchImpl) testEnv.__testFetch = fetchImpl;

  async function call(path, { method = "GET", code, headers, json, rawBody } = {}) {
    const requestHeaders = new Headers(headers);
    if (code !== undefined) requestHeaders.set("Authorization", `Bearer ${code}`);
    let body;
    if (rawBody !== undefined) {
      body = rawBody;
    } else if (json !== undefined) {
      body = JSON.stringify(json);
      if (!requestHeaders.has("Content-Type")) {
        requestHeaders.set("Content-Type", "application/json");
      }
    }
    const request = new Request(`${WORKER_ORIGIN}${path}`, {
      method,
      headers: requestHeaders,
      body,
    });
    const response = await worker.fetch(request, testEnv, {});
    const text = await response.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    return { response, text, json: parsed };
  }

  return { db: database, env: testEnv, call };
}

function assertCommonHeaders(response) {
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(
    response.headers.get("Access-Control-Allow-Headers"),
    "Authorization, Content-Type",
  );
  assert.equal(response.headers.get("Access-Control-Allow-Methods"), "GET, POST, OPTIONS");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(response.headers.get("Content-Type"), "application/json; charset=utf-8");
}

function assertError(result, status, code) {
  assert.equal(result.response.status, status);
  assertCommonHeaders(result.response);
  assert.ok(result.json && typeof result.json === "object", "error response must be JSON");
  assert.deepEqual(Object.keys(result.json), ["error"]);
  assert.deepEqual(Object.keys(result.json.error).sort(), ["code", "message"]);
  assert.equal(result.json.error.code, code);
  assert.equal(typeof result.json.error.message, "string");
  assert.ok(result.json.error.message.length > 0);
  return result.json.error;
}

async function createSpace(harness) {
  const result = await harness.call("/api/sync/spaces", { method: "POST" });
  assert.equal(result.response.status, 201);
  assertCommonHeaders(result.response);
  return result.json.code;
}

function aiConfig(overrides = {}) {
  return {
    apiKey: "sk-upstream-test-key",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
    enabled: true,
    ...overrides,
  };
}

function memoryHookPayload(config = aiConfig(), bodyOverrides = {}) {
  return {
    config,
    word: "memory",
    pos: "n.",
    definitionCn: "记忆",
    phonetic: "/ˈmeməri/",
    ...bodyOverrides,
  };
}

/** Small OpenAI-compatible mock. No real network request is ever made. */
function createAiFetch({ content = "{}", status = 200, rawBody } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    let body;
    if (rawBody !== undefined) {
      body = rawBody;
    } else if (status >= 200 && status < 300) {
      const text = typeof content === "string" ? content : JSON.stringify(content);
      body = JSON.stringify({ choices: [{ message: { content: text } }] });
    } else {
      body = JSON.stringify({ error: { message: "sensitive upstream detail" } });
    }
    return new Response(body, {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { calls, fetchImpl };
}

test("health, CORS preflight, unknown routes, and method limits", async () => {
  const harness = createHarness();

  const health = await harness.call("/api/health");
  assert.equal(health.response.status, 200);
  assertCommonHeaders(health.response);
  assert.deepEqual(health.json, { ok: true, service: "wangquan-cloud", version: 1 });

  const preflight = await harness.call("/api/sync/events", {
    method: "OPTIONS",
    headers: {
      Origin: "https://app.example",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "Authorization, Content-Type",
    },
  });
  assert.equal(preflight.response.status, 204);
  assert.equal(preflight.text, "");
  assertCommonHeaders(preflight.response);

  const wrongMethods = [
    ["POST", "/api/health", "GET, OPTIONS"],
    ["GET", "/api/sync/spaces", "POST, OPTIONS"],
    ["PUT", "/api/sync/events", "GET, POST, OPTIONS"],
    ["GET", "/api/ai/memory-hook", "POST, OPTIONS"],
  ];
  for (const [method, path, allow] of wrongMethods) {
    const result = await harness.call(path, { method });
    assertError(result, 405, "METHOD_NOT_ALLOWED");
    assert.equal(result.response.headers.get("Allow"), allow);
  }

  const missing = await harness.call("/api/does-not-exist", { method: "DELETE" });
  assertError(missing, 404, "NOT_FOUND");
});

test("space creation returns a canonical code and stores only its hash", async () => {
  const harness = createHarness();
  const before = Date.now();
  const result = await harness.call("/api/sync/spaces", { method: "POST" });
  const after = Date.now();

  assert.equal(result.response.status, 201);
  assertCommonHeaders(result.response);
  assert.deepEqual(Object.keys(result.json).sort(), ["code", "createdAt"]);
  const { code, createdAt } = result.json;
  assert.match(code, CANONICAL_CODE_PATTERN);
  assert.match(code, /^WQ(?:-[A-Z2-9]{4}){6}$/);
  assert.ok(Number.isSafeInteger(createdAt));
  assert.ok(createdAt >= before && createdAt <= after);

  const rows = queryAll(harness.db, "SELECT space_key, created_at FROM spaces");
  assert.equal(rows.length, 1);
  const expectedHash = createHash("sha256").update(code, "utf8").digest("hex");
  assert.equal(rows[0].space_key, expectedHash);
  assert.equal(rows[0].space_key.length, 64);
  assert.equal(rows[0].created_at, createdAt);
  assert.ok(!JSON.stringify(rows).includes(code));

  const codes = new Set([code]);
  for (let index = 0; index < 2; index += 1) {
    const next = await harness.call("/api/sync/spaces", { method: "POST" });
    assert.equal(next.response.status, 201);
    assert.match(next.json.code, CANONICAL_CODE_PATTERN);
    codes.add(next.json.code);
  }
  assert.equal(codes.size, 3);
  assert.equal(queryOne(harness.db, "SELECT count(*) AS count FROM spaces").count, 3);
});

test("auth accepts canonicalization variants and rejects invalid or unknown codes", async () => {
  const harness = createHarness();
  const code = await createSpace(harness);
  const variants = [
    code,
    code.toLowerCase(),
    code.replaceAll("-", ""),
    code.toLowerCase().replaceAll("-", "  "),
  ];

  for (const variant of variants) {
    const result = await harness.call("/api/sync/events", { code: variant });
    assert.equal(result.response.status, 200);
    assertCommonHeaders(result.response);
    assert.deepEqual(result.json, { events: [], cursor: 0, hasMore: false });
  }

  const lowerScheme = await harness.call("/api/sync/events", {
    headers: { Authorization: `bearer ${code}` },
  });
  assert.equal(lowerScheme.response.status, 200);
  assertCommonHeaders(lowerScheme.response);

  const rejections = [
    { headers: {} },
    { headers: { Authorization: "Basic abc" } },
    { headers: { Authorization: "Bearer" } },
    { code: "WQ-ABCD-EFGH-JKLM-NPQR-STUV-WX" },
    { code: "WQ-IOIO-ABCD-EFGH-JKLM-NPQR-STUV" },
    { code: UNKNOWN_VALID_CODE },
  ];
  for (const options of rejections) {
    const result = await harness.call("/api/sync/events", options);
    assertError(result, 401, "UNAUTHORIZED");
    if (options.code) assert.ok(!result.text.includes(options.code));
    assert.ok(!result.text.includes("Basic abc"));
  }
  assert.equal(queryOne(harness.db, "SELECT count(*) AS count FROM spaces").count, 1);
});

test("events round-trip normalized data, count duplicates, and stay per-space", async () => {
  const harness = createHarness();
  const codeA = await createSpace(harness);
  const codeB = await createSpace(harness);

  // Deliberately scramble input key order to prove the canonical normalized JSON is stored.
  const reviewInput = {
    id: "evt_roundtrip_review01",
    kind: "review",
    clientTs: 1_767_000_000_101,
    data: {
      paramVersion: REVIEW_PARAM_VERSION,
      rating: 4,
      lexemeKey: "lexeme:abandon",
      elapsedMs: 3210,
      ts: 1_767_000_000_001,
      queueType: "new",
    },
  };
  const settingInput = {
    id: "evt_roundtrip_setting1",
    kind: "setting",
    clientTs: 1_767_000_000_102,
    data: { updatedAt: 1_767_000_000_002, value: "2027-06-01", key: "examDate" },
  };
  const cacheInput = {
    id: "evt_roundtrip_cache001",
    kind: "ai_cache",
    clientTs: 1_767_000_000_103,
    data: {
      ts: 1_767_000_000_003,
      value: JSON.stringify({ memory_hook: "记忆钩子", model: "test-model" }),
      key: `${MEMORY_HOOK_PREFIX}lexeme:abandon`,
    },
  };
  const reviewData = {
    lexemeKey: "lexeme:abandon",
    ts: 1_767_000_000_001,
    rating: 4,
    elapsedMs: 3210,
    queueType: "new",
    paramVersion: REVIEW_PARAM_VERSION,
  };
  const settingData = { key: "examDate", value: "2027-06-01", updatedAt: 1_767_000_000_002 };
  const cacheData = { ...AI_CACHE_DATA, ts: 1_767_000_000_003 };

  const posted = await harness.call("/api/sync/events", {
    method: "POST",
    code: codeA,
    json: { events: [reviewInput, settingInput, cacheInput] },
  });
  assert.equal(posted.response.status, 200);
  assertCommonHeaders(posted.response);
  assert.deepEqual(posted.json, { accepted: 3, duplicates: 0 });

  const listed = await harness.call("/api/sync/events?after=0&limit=200", { code: codeA });
  assert.equal(listed.response.status, 200);
  assertCommonHeaders(listed.response);
  assert.deepEqual(listed.json, {
    events: [
      {
        seq: 1,
        id: reviewInput.id,
        kind: "review",
        data: reviewData,
        clientTs: reviewInput.clientTs,
      },
      {
        seq: 2,
        id: settingInput.id,
        kind: "setting",
        data: settingData,
        clientTs: settingInput.clientTs,
      },
      {
        seq: 3,
        id: cacheInput.id,
        kind: "ai_cache",
        data: cacheData,
        clientTs: cacheInput.clientTs,
      },
    ],
    cursor: 3,
    hasMore: false,
  });

  const stored = queryAll(
    harness.db,
    "SELECT seq, event_id, kind, data_json, client_ts, received_at FROM events ORDER BY seq",
  );
  assert.equal(stored.length, 3);
  assert.equal(stored[0].data_json, JSON.stringify(reviewData));
  assert.equal(stored[1].data_json, JSON.stringify(settingData));
  assert.equal(stored[2].data_json, JSON.stringify(cacheData));
  assert.equal(stored[0].client_ts, reviewInput.clientTs);
  assert.ok(Number.isSafeInteger(stored[0].received_at) && stored[0].received_at > 0);

  const reviewTwo = {
    id: "evt_roundtrip_review02",
    kind: "review",
    clientTs: 1_767_000_000_104,
    data: { ...reviewData, ts: 1_767_000_000_004, rating: 2 },
  };
  const repeated = await harness.call("/api/sync/events", {
    method: "POST",
    code: codeA,
    json: { events: [reviewInput, reviewInput, reviewTwo] },
  });
  assert.equal(repeated.response.status, 200);
  assertCommonHeaders(repeated.response);
  assert.deepEqual(repeated.json, { accepted: 1, duplicates: 2 });
  assert.equal(queryOne(harness.db, "SELECT count(*) AS count FROM events").count, 4);

  const otherSpace = await harness.call("/api/sync/events", {
    method: "POST",
    code: codeB,
    json: { events: [reviewInput] },
  });
  assert.equal(otherSpace.response.status, 200);
  assert.deepEqual(otherSpace.json, { accepted: 1, duplicates: 0 });

  const listA = await harness.call("/api/sync/events", { code: codeA });
  assert.deepEqual(
    listA.json.events.map((event) => event.id),
    [reviewInput.id, settingInput.id, cacheInput.id, reviewTwo.id],
  );
  // INSERT OR IGNORE consumes AUTOINCREMENT values even for ignored duplicates,
  // so assertions use relative cursor order rather than assuming contiguous seqs.
  const listASeqs = listA.json.events.map((event) => event.seq);
  assert.deepEqual(listASeqs.slice(0, 3), [1, 2, 3]);
  assert.ok(listASeqs.every((seq, index) => index === 0 || seq > listASeqs[index - 1]));
  assert.equal(listA.json.cursor, listASeqs[listASeqs.length - 1]);
  assert.equal(listA.json.hasMore, false);

  const listB = await harness.call("/api/sync/events", { code: codeB });
  assert.equal(listB.json.events.length, 1);
  assert.equal(listB.json.events[0].id, reviewInput.id);
  assert.ok(listB.json.events[0].seq > listASeqs[listASeqs.length - 1]);
  assert.equal(listB.json.cursor, listB.json.events[0].seq);
  assert.equal(listB.json.hasMore, false);
  assert.equal(queryOne(harness.db, "SELECT count(*) AS count FROM events").count, 5);
});

test("invalid event batches return 400 without inserting any event", async () => {
  const harness = createHarness();
  const code = await createSpace(harness);

  const withoutRating = { ...REVIEW_DATA };
  delete withoutRating.rating;
  const withoutSettingValue = { ...SETTING_DATA };
  delete withoutSettingValue.value;

  const invalidEvents = [
    ["null event", null],
    ["string event", "not-an-event"],
    ["short id", reviewEvent({ id: "short" })],
    ["id with whitespace", reviewEvent({ id: "evt_bad id_123" })],
    ["too-long id", reviewEvent({ id: "e".repeat(81) })],
    ["non-string id", { ...reviewEvent(), id: 12345678 }],
    ["unknown kind", { ...reviewEvent(), kind: "unknown_kind" }],
    ["negative clientTs", reviewEvent({ clientTs: -1 })],
    ["fractional clientTs", reviewEvent({ clientTs: 1.5 })],
    ["string clientTs", reviewEvent({ clientTs: "1767000000000" })],
    ["null data", { ...reviewEvent(), data: null }],
    ["array data", { ...reviewEvent(), data: [] }],
    ["review missing rating", { ...reviewEvent(), data: withoutRating }],
    ["review unknown field", reviewEvent({ data: { ...REVIEW_DATA, note: "extra" } })],
    ["review empty lexemeKey", reviewEvent({ data: { lexemeKey: "" } })],
    ["review oversized lexemeKey", reviewEvent({ data: { lexemeKey: "l".repeat(121) } })],
    ["review zero ts", reviewEvent({ data: { ts: 0 } })],
    ["review fractional ts", reviewEvent({ data: { ts: 1.5 } })],
    ["review zero rating", reviewEvent({ data: { rating: 0 } })],
    ["review rating above four", reviewEvent({ data: { rating: 5 } })],
    ["review negative elapsedMs", reviewEvent({ data: { elapsedMs: -1 } })],
    ["review oversized elapsedMs", reviewEvent({ data: { elapsedMs: 86_400_001 } })],
    ["review empty queueType", reviewEvent({ data: { queueType: "" } })],
    ["review oversized queueType", reviewEvent({ data: { queueType: "q".repeat(31) } })],
    ["review empty paramVersion", reviewEvent({ data: { paramVersion: "" } })],
    ["review oversized paramVersion", reviewEvent({ data: { paramVersion: "p".repeat(101) } })],
    ["setting empty key", settingEvent({ data: { key: "" } })],
    ["setting oversized key", settingEvent({ data: { key: "k".repeat(81) } })],
    ["setting AI config", settingEvent({ data: { key: "aiServiceConfig" } })],
    ["setting apiKey", settingEvent({ data: { key: "apiKey" } })],
    ["setting API Key", settingEvent({ data: { key: "API Key" } })],
    ["setting prefixed apiKey", settingEvent({ data: { key: "openaiApiKey" } })],
    ["setting syncCode", settingEvent({ data: { key: "syncCode" } })],
    ["setting sync-secret", settingEvent({ data: { key: "sync-secret" } })],
    ["setting syncConfig", settingEvent({ data: { key: "syncConfig" } })],
    ["setting syncState", settingEvent({ data: { key: "syncState" } })],
    ["setting syncEnabled", settingEvent({ data: { key: "syncEnabled" } })],
    ["setting cloudSyncConfig", settingEvent({ data: { key: "cloudSyncConfig" } })],
    ["setting pairingCode", settingEvent({ data: { key: "pairingCode" } })],
    ["setting missing value", { ...settingEvent(), data: withoutSettingValue }],
    ["setting non-string value", settingEvent({ data: { value: 40 } })],
    ["setting oversized value", settingEvent({ data: { value: "v".repeat(10_001) } })],
    ["setting negative updatedAt", settingEvent({ data: { updatedAt: -1 } })],
    ["setting fractional updatedAt", settingEvent({ data: { updatedAt: 1.5 } })],
    ["setting unknown field", settingEvent({ data: { ...SETTING_DATA, note: "extra" } })],
    ["cache wrong prefix", aiCacheEvent({ data: { key: "other:lexeme:abandon" } })],
    ["cache oversized key", aiCacheEvent({ data: { key: `${MEMORY_HOOK_PREFIX}${"k".repeat(189)}` } })],
    ["cache non-string value", aiCacheEvent({ data: { value: 42 } })],
    ["cache oversized value", aiCacheEvent({ data: { value: "v".repeat(8001) } })],
    ["cache negative ts", aiCacheEvent({ data: { ts: -1 } })],
    ["cache fractional ts", aiCacheEvent({ data: { ts: 1.5 } })],
    ["cache unknown field", aiCacheEvent({ data: { ...AI_CACHE_DATA, note: "extra" } })],
  ];

  for (const [label, badEvent] of invalidEvents) {
    const result = await harness.call("/api/sync/events", {
      method: "POST",
      code,
      json: { events: [reviewEvent(), badEvent] },
    });
    const error = assertError(result, 400, "INVALID_EVENTS");
    assert.ok(error.message.length <= 120, label);
    assert.equal(
      queryOne(harness.db, "SELECT count(*) AS count FROM events").count,
      0,
      `batch containing ${label} must not persist its valid first event`,
    );
  }

  for (const payload of [null, [], {}, { events: null }, { events: {} }]) {
    const result = await harness.call("/api/sync/events", {
      method: "POST",
      code,
      json: payload,
    });
    assertError(result, 400, "INVALID_EVENTS");
  }

  const tooMany = Array.from({ length: 201 }, () => reviewEvent());
  const tooManyResult = await harness.call("/api/sync/events", {
    method: "POST",
    code,
    json: { events: tooMany },
  });
  const tooManyError = assertError(tooManyResult, 400, "INVALID_EVENTS");
  assert.ok(tooManyError.message.includes("200"));
  assert.equal(queryOne(harness.db, "SELECT count(*) AS count FROM events").count, 0);

  const cacheKeyMax = `${MEMORY_HOOK_PREFIX}${"k".repeat(200 - MEMORY_HOOK_PREFIX.length)}`;
  const boundaryBatch = [
    {
      id: "evt_min1",
      kind: "review",
      clientTs: 0,
      data: {
        lexemeKey: "l".repeat(120),
        ts: 1,
        rating: 1,
        elapsedMs: 0,
        queueType: "q".repeat(30),
        paramVersion: "p".repeat(100),
      },
    },
    {
      id: "e".repeat(80),
      kind: "review",
      clientTs: Number.MAX_SAFE_INTEGER,
      data: {
        lexemeKey: "L".repeat(120),
        ts: Number.MAX_SAFE_INTEGER,
        rating: 4,
        elapsedMs: 86_400_000,
        queueType: "Q".repeat(30),
        paramVersion: "P".repeat(100),
      },
    },
    {
      id: nextEventId(),
      kind: "setting",
      clientTs: Number.MAX_SAFE_INTEGER,
      data: {
        key: `custom_${"k".repeat(73)}`,
        value: "v".repeat(10_000),
        updatedAt: Number.MAX_SAFE_INTEGER,
      },
    },
    {
      id: nextEventId(),
      kind: "ai_cache",
      clientTs: Number.MAX_SAFE_INTEGER,
      data: { key: cacheKeyMax, value: "x".repeat(8000), ts: 0 },
    },
  ];
  assert.equal(cacheKeyMax.length, 200);
  const boundaryResult = await harness.call("/api/sync/events", {
    method: "POST",
    code,
    json: { events: boundaryBatch },
  });
  assert.equal(boundaryResult.response.status, 200);
  assert.deepEqual(boundaryResult.json, { accepted: 4, duplicates: 0 });
  assert.equal(queryOne(harness.db, "SELECT count(*) AS count FROM events").count, 4);
});

test("event listing honors cursor pagination, default/max limits, and query validation", async () => {
  const harness = createHarness();
  const code = await createSpace(harness);
  const events = Array.from({ length: 501 }, (_, index) => ({
    id: `evt_page_${String(index).padStart(4, "0")}`,
    kind: "setting",
    clientTs: 1000 + index,
    data: { key: "dailyNewWords", value: String(index + 1), updatedAt: 1000 + index },
  }));

  for (let index = 0; index < events.length; index += 200) {
    const batch = events.slice(index, index + 200);
    const posted = await harness.call("/api/sync/events", {
      method: "POST",
      code,
      json: { events: batch },
    });
    assert.equal(posted.response.status, 200);
    assert.deepEqual(posted.json, { accepted: batch.length, duplicates: 0 });
  }

  const defaultPage = await harness.call("/api/sync/events", { code });
  assert.equal(defaultPage.response.status, 200);
  assertCommonHeaders(defaultPage.response);
  assert.equal(defaultPage.json.events.length, 200);
  assert.equal(defaultPage.json.events[0].seq, 1);
  assert.equal(defaultPage.json.events[199].seq, 200);
  assert.equal(defaultPage.json.cursor, 200);
  assert.equal(defaultPage.json.hasMore, true);

  const smallPage = await harness.call("/api/sync/events?after=200&limit=2", { code });
  assert.deepEqual(
    smallPage.json.events.map((event) => event.seq),
    [201, 202],
  );
  assert.equal(smallPage.json.cursor, 202);
  assert.equal(smallPage.json.hasMore, true);

  const cappedPage = await harness.call("/api/sync/events?limit=10000", { code });
  assert.equal(cappedPage.json.events.length, 500);
  assert.equal(cappedPage.json.events[499].seq, 500);
  assert.equal(cappedPage.json.cursor, 500);
  assert.equal(cappedPage.json.hasMore, true);

  const finalPage = await harness.call("/api/sync/events?after=500&limit=10000", { code });
  assert.deepEqual(
    finalPage.json.events.map((event) => event.seq),
    [501],
  );
  assert.equal(finalPage.json.cursor, 501);
  assert.equal(finalPage.json.hasMore, false);

  for (const after of [501, 9999]) {
    const empty = await harness.call(`/api/sync/events?after=${after}&limit=2`, { code });
    assert.deepEqual(empty.json, { events: [], cursor: after, hasMore: false });
  }

  const invalidQueries = [
    "after=-1",
    "after=1.5",
    "after=abc",
    "after=",
    "after=9007199254740992",
    "limit=0",
    "limit=-1",
    "limit=abc",
    "limit=1.5",
    "limit=",
  ];
  for (const query of invalidQueries) {
    const result = await harness.call(`/api/sync/events?${query}`, { code });
    assertError(result, 400, "INVALID_QUERY");
  }

  const unauthenticated = await harness.call("/api/sync/events?limit=0");
  assertError(unauthenticated, 401, "UNAUTHORIZED");
  const unknownSpace = await harness.call("/api/sync/events?limit=0", { code: UNKNOWN_VALID_CODE });
  assertError(unknownSpace, 401, "UNAUTHORIZED");
});

test("request limits and malformed bodies fail before any write or upstream call", async () => {
  const upstream = createAiFetch({ content: { memory_hook: "should not run" } });
  const harness = createHarness({ fetchImpl: upstream.fetchImpl });
  const code = await createSpace(harness);

  const malformed = await harness.call("/api/sync/events", {
    method: "POST",
    code,
    rawBody: "{",
  });
  assertError(malformed, 400, "INVALID_REQUEST_BODY");

  const emptyBatch = await harness.call("/api/sync/events", {
    method: "POST",
    code,
    json: { events: [] },
  });
  assert.equal(emptyBatch.response.status, 200);
  assertCommonHeaders(emptyBatch.response);
  assert.deepEqual(emptyBatch.json, { accepted: 0, duplicates: 0 });

  const oversizedEvents = await harness.call("/api/sync/events", {
    method: "POST",
    code,
    rawBody: new Uint8Array(1_000_001).fill(0x20),
  });
  assertError(oversizedEvents, 413, "PAYLOAD_TOO_LARGE");

  const oversizedEventsWithInvalidAuth = await harness.call("/api/sync/events", {
    method: "POST",
    rawBody: new Uint8Array(1_000_001).fill(0x20),
  });
  assertError(oversizedEventsWithInvalidAuth, 401, "UNAUTHORIZED");

  const malformedAi = await harness.call("/api/ai/memory-hook", {
    method: "POST",
    code,
    rawBody: "{",
  });
  assertError(malformedAi, 400, "INVALID_REQUEST_BODY");

  const oversizedAi = await harness.call("/api/ai/memory-hook", {
    method: "POST",
    code,
    rawBody: new Uint8Array(64 * 1024 + 1).fill(0x20),
  });
  assertError(oversizedAi, 413, "PAYLOAD_TOO_LARGE");

  assert.equal(queryOne(harness.db, "SELECT count(*) AS count FROM events").count, 0);
  assert.equal(upstream.calls.length, 0);
});

test("memory-hook relay uses redirect:error, never forwards the sync token, and stores nothing", async () => {
  const upstream = createAiFetch({ content: { memory_hook: "  借 由  记忆  宫殿  " } });
  const harness = createHarness({ fetchImpl: upstream.fetchImpl });
  const code = await createSpace(harness);
  const config = aiConfig({ model: "  deepseek-chat  " });
  const payload = {
    config,
    word: "  memory   palace  ",
    pos: "  n.  ",
    definitionCn: "  记忆  宫殿  ",
    phonetic: " /ˈmeməri/ ",
  };

  const result = await harness.call("/api/ai/memory-hook", {
    method: "POST",
    code,
    json: payload,
  });
  assert.equal(result.response.status, 200);
  assertCommonHeaders(result.response);
  assert.deepEqual(result.json, { memory_hook: "借 由 记忆 宫殿", model: "deepseek-chat" });

  assert.equal(upstream.calls.length, 1);
  const { url, init } = upstream.calls[0];
  assert.equal(url, "https://api.deepseek.com/chat/completions");
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.equal(init.headers.Authorization, `Bearer ${config.apiKey}`);
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.ok(!init.headers.Authorization.includes(code));
  assert.ok(!init.body.includes(config.apiKey));
  assert.ok(!init.body.includes(code));

  const upstreamBody = JSON.parse(init.body);
  assert.equal(upstreamBody.model, "deepseek-chat");
  const userMessage = upstreamBody.messages.find((message) => message.role === "user").content;
  assert.match(userMessage, /单词：memory palace/);
  assert.match(userMessage, /主要词性：n\./);
  assert.match(userMessage, /音标：\/ˈmeməri\//);
  assert.match(userMessage, /常见中文释义：记忆 宫殿/);

  assert.ok(!result.text.includes(code));
  assert.ok(!result.text.includes(config.apiKey));
  assert.equal(queryOne(harness.db, "SELECT count(*) AS count FROM events").count, 0);
  assert.equal(queryOne(harness.db, "SELECT count(*) AS count FROM spaces").count, 1);

  const noAuth = await harness.call("/api/ai/memory-hook", {
    method: "POST",
    json: payload,
  });
  assertError(noAuth, 401, "UNAUTHORIZED");
  assert.ok(!noAuth.text.includes(code));
  assert.ok(!noAuth.text.includes(config.apiKey));
  assert.equal(upstream.calls.length, 1);
});

test("AI config rejects bad URLs, disabled config, and credential issues before fetching", async () => {
  const upstream = createAiFetch({ content: { memory_hook: "should not run" } });
  const harness = createHarness({ fetchImpl: upstream.fetchImpl });
  const code = await createSpace(harness);

  const invalidConfigs = [
    ["disabled", { enabled: false }, 403, "AI_DISABLED"],
    ["enabled not boolean", { enabled: "true" }, 403, "AI_DISABLED"],
    ["empty API key", { apiKey: "" }, 400, "MISSING_API_KEY"],
    ["too-long API key", { apiKey: "k".repeat(513) }, 400, "INVALID_API_KEY"],
    ["empty model", { model: "   " }, 400, "MISSING_MODEL"],
    ["too-long model", { model: "m".repeat(101) }, 400, "INVALID_MODEL"],
    ["malformed base URL", { baseUrl: "api.deepseek.com" }, 400, "INVALID_BASE_URL"],
    ["plain HTTP", { baseUrl: "http://api.deepseek.com" }, 400, "INVALID_BASE_URL"],
    ["URL credentials", { baseUrl: "https://user:pass@api.deepseek.com" }, 400, "INVALID_BASE_URL"],
    ["query string", { baseUrl: "https://api.deepseek.com?trace=1" }, 400, "INVALID_BASE_URL"],
    ["fragment", { baseUrl: "https://api.deepseek.com#fragment" }, 400, "INVALID_BASE_URL"],
    ["unlisted host", { baseUrl: "https://evil.example.com" }, 400, "AI_HOST_NOT_ALLOWED"],
    [
      "lookalike suffix",
      { baseUrl: "https://api.deepseek.com.evil.example" },
      400,
      "AI_HOST_NOT_ALLOWED",
    ],
    [
      "lookalike userinfo",
      { baseUrl: "https://api.deepseek.com@evil.example" },
      400,
      "AI_HOST_NOT_ALLOWED",
    ],
    [
      "lookalike path",
      { baseUrl: "https://evil.example/api.deepseek.com" },
      400,
      "AI_HOST_NOT_ALLOWED",
    ],
  ];

  for (const [label, overrides, status, errorCode] of invalidConfigs) {
    const result = await harness.call("/api/ai/memory-hook", {
      method: "POST",
      code,
      json: memoryHookPayload(aiConfig(overrides)),
    });
    const error = assertError(result, status, errorCode);
    assert.match(error.message, /[\u4e00-\u9fff]/, label);
    assert.ok(!result.text.includes("sk-upstream-test-key"));
    assert.ok(!result.text.includes(code));
    assert.ok(!result.text.includes("evil.example"));
  }

  const missingConfig = await harness.call("/api/ai/memory-hook", {
    method: "POST",
    code,
    json: { word: "memory", pos: "n.", definitionCn: "记忆", phonetic: "" },
  });
  assertError(missingConfig, 403, "AI_DISABLED");
  assert.equal(upstream.calls.length, 0);

  const missingWord = await harness.call("/api/ai/memory-hook", {
    method: "POST",
    code,
    json: memoryHookPayload(aiConfig(), { word: "   " }),
  });
  const missingWordError = assertError(missingWord, 400, "INVALID_REQUEST_BODY");
  assert.match(missingWordError.message, /[\u4e00-\u9fff]/);
  assert.equal(upstream.calls.length, 0);
});

test("AI host allowlist honors AI_ALLOWED_HOSTS and falls back to its default", async () => {
  const customUpstream = createAiFetch({ content: { memory_hook: "proxy hook" } });
  const custom = createHarness({
    env: { AI_ALLOWED_HOSTS: " proxy.example.com , alt.example.com " },
    fetchImpl: customUpstream.fetchImpl,
  });
  const customCode = await createSpace(custom);

  const allowed = await custom.call("/api/ai/memory-hook", {
    method: "POST",
    code: customCode,
    json: memoryHookPayload(aiConfig({ baseUrl: "https://PROXY.example.com/v1" })),
  });
  assert.equal(allowed.response.status, 200);
  assertCommonHeaders(allowed.response);
  assert.deepEqual(allowed.json, { memory_hook: "proxy hook", model: "deepseek-chat" });
  assert.equal(customUpstream.calls.length, 1);
  assert.equal(customUpstream.calls[0].url, "https://proxy.example.com/v1/chat/completions");
  assert.equal(customUpstream.calls[0].init.redirect, "error");

  const blocked = await custom.call("/api/ai/memory-hook", {
    method: "POST",
    code: customCode,
    json: memoryHookPayload(aiConfig({ baseUrl: "https://api.deepseek.com" })),
  });
  assertError(blocked, 400, "AI_HOST_NOT_ALLOWED");
  assert.equal(customUpstream.calls.length, 1);

  const defaultUpstream = createAiFetch({ content: { memory_hook: "default host hook" } });
  const defaults = createHarness({ fetchImpl: defaultUpstream.fetchImpl });
  delete defaults.env.AI_ALLOWED_HOSTS;
  const defaultCode = await createSpace(defaults);
  const defaultResult = await defaults.call("/api/ai/memory-hook", {
    method: "POST",
    code: defaultCode,
    json: memoryHookPayload(aiConfig({ baseUrl: "https://api.openai.com/v1" })),
  });
  assert.equal(defaultResult.response.status, 200);
  assert.deepEqual(defaultResult.json, {
    memory_hook: "default host hook",
    model: "deepseek-chat",
  });
  assert.equal(defaultUpstream.calls[0].url, "https://api.openai.com/v1/chat/completions");
  assert.equal(defaultUpstream.calls[0].init.redirect, "error");
});

test("origin-explanation requires a usable chain and relays sanitized results", async () => {
  const upstream = createAiFetch({ content: { explanation: "  来自   古法语   的借词。 " } });
  const harness = createHarness({ fetchImpl: upstream.fetchImpl });
  const code = await createSpace(harness);
  const config = aiConfig({ baseUrl: "https://api.openai.com/v1", model: "gpt-test" });
  const basePayload = {
    config,
    word: "  nice  ",
    pos: " adj. ",
    definitionCn: " 好的 ",
    phonetic: " /naɪs/ ",
  };

  for (const chain of [undefined, [], "not-an-array", [null, 3, "x"]]) {
    const result = await harness.call("/api/ai/origin-explanation", {
      method: "POST",
      code,
      json: { ...basePayload, chain },
    });
    const error = assertError(result, 400, "MISSING_ETYMOLOGY_CHAIN");
    assert.match(error.message, /[\u4e00-\u9fff]/);
  }
  assert.equal(upstream.calls.length, 0);

  const chain = [
    {
      relType: "borrowed",
      lang: "Old French",
      form: "nice",
      gloss: "foolish, simple",
    },
  ];
  const result = await harness.call("/api/ai/origin-explanation", {
    method: "POST",
    code,
    json: { ...basePayload, chain },
  });
  assert.equal(result.response.status, 200);
  assertCommonHeaders(result.response);
  assert.deepEqual(result.json, { explanation: "来自 古法语 的借词。", model: "gpt-test" });
  assert.equal(upstream.calls.length, 1);

  const { url, init } = upstream.calls[0];
  assert.equal(url, "https://api.openai.com/v1/chat/completions");
  assert.equal(init.redirect, "error");
  assert.equal(init.headers.Authorization, `Bearer ${config.apiKey}`);
  assert.ok(!init.headers.Authorization.includes(code));
  assert.ok(!init.body.includes(code));

  const upstreamBody = JSON.parse(init.body);
  const userMessage = upstreamBody.messages.find((message) => message.role === "user").content;
  assert.match(userMessage, /现代单词：nice/);
  assert.match(userMessage, /借自/);
  assert.match(userMessage, /Old French/);
  assert.match(userMessage, /nice/);
  assert.match(userMessage, /foolish, simple/);

  assert.ok(!result.text.includes(config.apiKey));
  assert.ok(!result.text.includes(code));
  assert.equal(queryOne(harness.db, "SELECT count(*) AS count FROM events").count, 0);
});

test("AI failures map through AiServiceError and unknown errors remain generic and secret-free", async () => {
  const limitedUpstream = createAiFetch({ status: 429 });
  const limitedHarness = createHarness({ fetchImpl: limitedUpstream.fetchImpl });
  const limitedCode = await createSpace(limitedHarness);
  const config = aiConfig();
  const limited = await limitedHarness.call("/api/ai/memory-hook", {
    method: "POST",
    code: limitedCode,
    json: memoryHookPayload(config),
  });
  const limitedError = assertError(limited, 429, "UPSTREAM_HTTP_ERROR");
  assert.equal(limitedError.message, "API 请求过于频繁或额度受限，请稍后重试。");
  assert.equal(limitedUpstream.calls.length, 1);
  for (const secret of [config.apiKey, limitedCode, "sensitive upstream detail"]) {
    assert.ok(!limited.text.includes(secret));
  }

  const badEnvelopeUpstream = createAiFetch({ rawBody: "not-json" });
  const badEnvelopeHarness = createHarness({ fetchImpl: badEnvelopeUpstream.fetchImpl });
  const badEnvelopeCode = await createSpace(badEnvelopeHarness);
  const badEnvelope = await badEnvelopeHarness.call("/api/ai/memory-hook", {
    method: "POST",
    code: badEnvelopeCode,
    json: memoryHookPayload(config),
  });
  const badEnvelopeError = assertError(badEnvelope, 502, "INVALID_UPSTREAM_RESPONSE");
  assert.match(badEnvelopeError.message, /[\u4e00-\u9fff]/);
  assert.equal(badEnvelopeUpstream.calls.length, 1);
  assert.ok(!badEnvelope.text.includes(config.apiKey));
  assert.ok(!badEnvelope.text.includes(badEnvelopeCode));

  const throwingCalls = [];
  const throwingFetch = async (url, init) => {
    throwingCalls.push({ url, init });
    return new Proxy(
      {},
      {
        get(_target, property) {
          if (property === "then") return undefined;
          if (property === "ok") throw new Error("sensitive implementation detail");
          return undefined;
        },
      },
    );
  };
  const throwingHarness = createHarness({ fetchImpl: throwingFetch });
  const throwingCode = await createSpace(throwingHarness);
  const unknown = await throwingHarness.call("/api/ai/memory-hook", {
    method: "POST",
    code: throwingCode,
    json: memoryHookPayload(config),
  });
  const unknownError = assertError(unknown, 500, "INTERNAL_ERROR");
  assert.match(unknownError.message, /[\u4e00-\u9fff]/);
  assert.equal(throwingCalls.length, 1);
  for (const secret of [config.apiKey, throwingCode, "sensitive implementation detail"]) {
    assert.ok(!unknown.text.includes(secret));
  }

  const databaseHarness = createHarness();
  databaseHarness.env.DB = {
    prepare() {
      return {
        bind() {
          return this;
        },
        async first() {
          throw new Error("SQLITE_ERROR: sensitive database detail");
        },
      };
    },
  };
  const databaseFailure = await databaseHarness.call("/api/sync/events", {
    code: UNKNOWN_VALID_CODE,
  });
  const databaseError = assertError(databaseFailure, 500, "INTERNAL_ERROR");
  assert.match(databaseError.message, /[\u4e00-\u9fff]/);
  assert.ok(!databaseFailure.text.includes("SQLITE_ERROR"));
  assert.ok(!databaseFailure.text.includes("sensitive database detail"));
  assert.ok(!databaseFailure.text.includes(UNKNOWN_VALID_CODE));
});
