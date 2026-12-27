import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { createHandler } = require("../functions/wangquan-api/handler.js");

const REVIEW_PARAM_VERSION = "ts-fsrs@6.0.1:FSRS-6:retention=0.9";
const SYNC_CODE_PATTERN = /^WQ(?:-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}){6}$/;

class MemoryDb {
  constructor() {
    this.spaces = new Map();
    this.events = [];
    this.nextSeq = 1;
  }

  async createSpace(spaceKey, createdAt) {
    if (this.spaces.has(spaceKey)) return false;
    this.spaces.set(spaceKey, createdAt);
    return true;
  }

  async hasSpace(spaceKey) {
    return this.spaces.has(spaceKey);
  }

  async listEvents(spaceKey, after, limit) {
    return this.events
      .filter((event) => event.spaceKey === spaceKey && event.seq > after)
      .sort((a, b) => a.seq - b.seq)
      .slice(0, limit)
      .map((event) => ({
        seq: event.seq,
        eventId: event.id,
        kind: event.kind,
        dataJson: structuredClone(event.data),
        clientTs: event.clientTs,
      }));
  }

  async addEvents(spaceKey, events, receivedAt) {
    let accepted = 0;
    for (const event of events) {
      if (this.events.some((item) => item.spaceKey === spaceKey && item.id === event.id)) continue;
      this.events.push({
        spaceKey,
        seq: this.nextSeq++,
        id: event.id,
        kind: event.kind,
        data: structuredClone(event.data),
        clientTs: event.clientTs,
        receivedAt,
      });
      accepted += 1;
    }
    return { accepted };
  }
}

function makeHandler() {
  const db = new MemoryDb();
  const errors = [];
  const handler = createHandler({
    db,
    now: () => 1_767_000_000_000,
    logger: { error: (message) => errors.push(message) },
  });
  return { db, errors, handler };
}

function event({
  method = "GET",
  path = "/api/health",
  headers = {},
  query = {},
  body = null,
  base64 = false,
} = {}) {
  let encoded = null;
  if (body !== null) {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    encoded = base64 ? Buffer.from(text, "utf8").toString("base64") : text;
  }
  return {
    httpMethod: method,
    path,
    headers,
    queryStringParameters: query,
    body: encoded,
    isBase64Encoded: base64,
  };
}

async function createSpace(handler) {
  const result = await handler(event({ method: "POST", path: "/api/sync/spaces" }));
  assert.equal(result.statusCode, 201);
  return JSON.parse(result.body);
}

function auth(code) {
  return { Authorization: `Bearer ${code}` };
}

const REVIEW_EVENT = Object.freeze({
  id: "evt_review_00000001",
  kind: "review",
  clientTs: 1_767_000_000_001,
  data: {
    lexemeKey: "lexeme:abandon",
    ts: 1_767_000_000_001,
    rating: 3,
    elapsedMs: 1200,
    queueType: "review",
    paramVersion: REVIEW_PARAM_VERSION,
  },
});

const SETTING_EVENT = Object.freeze({
  id: "evt_setting_0000001",
  kind: "setting",
  clientTs: 1_767_000_000_002,
  data: { key: "dailyNewWords", value: "25", updatedAt: 1_767_000_000_002 },
});

const AI_CACHE_EVENT = Object.freeze({
  id: "evt_ai_cache_000001",
  kind: "ai_cache",
  clientTs: 1_767_000_000_003,
  data: {
    key: "memory-hook:lexeme:abandon",
    value: JSON.stringify({ memoryHook: "abandon = 放下", source: "ai" }),
    ts: 1_767_000_000_003,
  },
});

test("health, CORS preflight, unknown routes, and method limits", async () => {
  const { handler } = makeHandler();

  const health = await handler(event());
  assert.equal(health.statusCode, 200);
  assert.deepEqual(JSON.parse(health.body), {
    ok: true,
    service: "wangquan-cloudbase",
    version: 1,
  });
  assert.equal(health.headers["Access-Control-Allow-Origin"], "*");
  assert.match(health.headers["Content-Type"], /application\/json/);

  const strippedPathHealth = await handler(event({ path: "/health" }));
  assert.equal(strippedPathHealth.statusCode, 200);

  const preflight = await handler(event({ method: "OPTIONS", path: "/api/sync/events" }));
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.body, "");
  assert.equal(preflight.headers["Access-Control-Allow-Origin"], "*");
  assert.match(preflight.headers["Access-Control-Allow-Headers"], /Authorization/);
  assert.match(preflight.headers["Access-Control-Allow-Methods"], /POST/);

  const unknown = await handler(event({ path: "/api/missing" }));
  assert.equal(unknown.statusCode, 404);
  assert.equal(JSON.parse(unknown.body).error.code, "NOT_FOUND");

  const wrongMethod = await handler(event({ method: "GET", path: "/api/sync/spaces" }));
  assert.equal(wrongMethod.statusCode, 405);
  assert.equal(wrongMethod.headers.Allow, "POST, OPTIONS");
});

test("space creation stores only a hash and authenticates equivalent code spellings", async () => {
  const { db, handler } = makeHandler();
  const created = await createSpace(handler);
  assert.match(created.code, SYNC_CODE_PATTERN);
  assert.equal(created.createdAt, 1_767_000_000_000);
  assert.equal(db.spaces.size, 1);
  const expectedKey = crypto.createHash("sha256").update(created.code, "utf8").digest("hex");
  assert.equal(db.spaces.has(expectedKey), true);
  assert.equal(db.spaces.has(created.code), false);

  const compactLower = `  ${created.code.replace(/-/g, "").toLowerCase()}  `;
  const list = await handler(
    event({ path: "/api/sync/events", headers: { authorization: `Bearer ${compactLower}` } }),
  );
  assert.equal(list.statusCode, 200);
  assert.deepEqual(JSON.parse(list.body), { events: [], cursor: 0, hasMore: false });

  const unauthorized = await handler(event({ path: "/api/sync/events" }));
  assert.equal(unauthorized.statusCode, 401);
  const unknownCode = await handler(
    event({ path: "/api/sync/events", headers: auth("WQ-AAAA-BBBB-CCCC-DDDD-EEEE-FFFF") }),
  );
  assert.equal(unknownCode.statusCode, 401);
});

test("events round-trip normalized data, deduplicate, paginate, and stay per-space", async () => {
  const { handler } = makeHandler();
  const space = await createSpace(handler);
  const other = await createSpace(handler);
  const headers = { ...auth(space.code), "Content-Type": "application/json" };

  const pushed = await handler(
    event({
      method: "POST",
      path: "/api/sync/events",
      headers,
      body: { events: [REVIEW_EVENT, SETTING_EVENT, AI_CACHE_EVENT] },
    }),
  );
  assert.equal(pushed.statusCode, 200);
  assert.deepEqual(JSON.parse(pushed.body), { accepted: 3, duplicates: 0 });

  const duplicate = await handler(
    event({
      method: "POST",
      path: "/api/sync/events",
      headers,
      body: { events: [REVIEW_EVENT, SETTING_EVENT, AI_CACHE_EVENT] },
    }),
  );
  assert.deepEqual(JSON.parse(duplicate.body), { accepted: 0, duplicates: 3 });

  const firstPage = await handler(
    event({ path: "/api/sync/events", headers, query: { after: "0", limit: "2" } }),
  );
  assert.equal(firstPage.statusCode, 200);
  const page1 = JSON.parse(firstPage.body);
  assert.equal(page1.events.length, 2);
  assert.equal(page1.hasMore, true);
  assert.deepEqual(page1.events[0], {
    seq: 1,
    id: REVIEW_EVENT.id,
    kind: "review",
    data: REVIEW_EVENT.data,
    clientTs: REVIEW_EVENT.clientTs,
  });

  const secondPage = await handler(
    event({ path: "/api/sync/events", headers, query: { after: String(page1.cursor), limit: "2" } }),
  );
  const page2 = JSON.parse(secondPage.body);
  assert.equal(page2.events.length, 1);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.events[0].id, AI_CACHE_EVENT.id);
  assert.equal(page2.events[0].kind, "ai_cache");
  assert.equal(page2.events[0].data.key, AI_CACHE_EVENT.data.key);
  assert.equal(page2.cursor, 3);

  const otherList = await handler(
    event({ path: "/api/sync/events", headers: auth(other.code) }),
  );
  assert.deepEqual(JSON.parse(otherList.body), { events: [], cursor: 0, hasMore: false });
});

test("invalid batches are rejected atomically and public errors stay JSON", async () => {
  const { db, handler } = makeHandler();
  const space = await createSpace(handler);
  const headers = auth(space.code);

  const invalidBatch = await handler(
    event({
      method: "POST",
      path: "/api/sync/events",
      headers,
      body: { events: [REVIEW_EVENT, { ...REVIEW_EVENT, id: "evt_bad_0000000002", kind: "other" }] },
    }),
  );
  assert.equal(invalidBatch.statusCode, 400);
  assert.equal(JSON.parse(invalidBatch.body).error.code, "INVALID_EVENTS");
  assert.equal(db.events.length, 0);

  for (const key of ["aiServiceConfig", "apiKey", "syncCode", "cloudBackupToken"]) {
    const rejected = await handler(
      event({
        method: "POST",
        path: "/api/sync/events",
        headers,
        body: {
          events: [
            {
              id: "evt_setting_bad_001",
              kind: "setting",
              clientTs: 1,
              data: { key, value: "secret", updatedAt: 1 },
            },
          ],
        },
      }),
    );
    assert.equal(rejected.statusCode, 400);
  }

  const multi = await handler(
    event({
      method: "POST",
      path: "/api/sync/events",
      headers,
      body: { events: new Array(201).fill(REVIEW_EVENT) },
    }),
  );
  assert.equal(multi.statusCode, 400);
  assert.equal(db.events.length, 0);
});

test("request limits, invalid queries, and base64 bodies are handled", async () => {
  const { handler } = makeHandler();
  const space = await createSpace(handler);
  const headers = auth(space.code);

  const oversized = await handler(
    event({
      method: "POST",
      path: "/api/sync/events",
      headers,
      body: JSON.stringify({ events: [], padding: "x".repeat(1_000_100) }),
    }),
  );
  assert.equal(oversized.statusCode, 413);

  const malformed = await handler(
    event({ method: "POST", path: "/api/sync/events", headers, body: "{" }),
  );
  assert.equal(malformed.statusCode, 400);

  for (const query of [{ after: "-1" }, { after: "abc" }, { after: "1.2" }, { limit: "0" }, { limit: "x" }]) {
    const bad = await handler(event({ path: "/api/sync/events", headers, query }));
    assert.equal(bad.statusCode, 400);
    assert.equal(JSON.parse(bad.body).error.code, "INVALID_QUERY");
  }

  const encoded = await handler(
    event({
      method: "POST",
      path: "/api/sync/events",
      headers,
      body: { events: [REVIEW_EVENT] },
      base64: true,
    }),
  );
  assert.equal(encoded.statusCode, 200);
  assert.deepEqual(JSON.parse(encoded.body), { accepted: 1, duplicates: 0 });
});
