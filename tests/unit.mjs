// Storage, FSRS integration, domain rules and backup tests.
// Run with: node tests/unit.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import initSqlJs from "sql.js";
import * as FSRS from "ts-fsrs";
import { IDBFactory } from "fake-indexeddb";

import { SqlJsStorage } from "../app/storage.js";
import { BackupError, buildBackupPayload, canonicalJson, verifyBackupPayload } from "../app/backup.js";
import {
  CloudSyncError,
  cloudRequest,
  createSyncSpace,
  normalizeSyncCode,
  pullSyncEvents,
  pushSyncEvents,
} from "../app/cloud-sync.js";
import {
  LEGACY_STORAGE_KEY,
  base64ToBytes,
  bytesToBase64,
  openUserPersistence,
} from "../app/persist.js";
import {
  AI_SERVICE_CONFIG_KEY,
  APP_VERSION,
  DEFAULT_AI_CONFIG,
  DEFAULT_ONBOARDING,
  DEFAULT_SIDEBAR_CARDS,
  ONBOARDING_KEY,
  PARAM_VERSION,
  SIDEBAR_CARDS_KEY,
  STUDY_PRESETS,
  calculateNewTarget,
  calendarDaysUntil,
  formatInterval,
  isValidAiBaseUrl,
  normalizeAiConfig,
  normalizeDeckId,
  normalizeSettings,
  normalizeSidebarCards,
  onboardingSettings,
  posLabel,
  shouldPauseForBreak,
  sourceLabel,
} from "../app/domain.js";
import {
  AiServiceError,
  buildOriginExplanationMessages,
  generateMemoryHook,
  generateOriginExplanation,
  resolveChatEndpoint,
} from "../scripts/ai-service.mjs";
import { startServer } from "../scripts/serve.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DICT_PATH =
  process.env.WORD_ORIGIN_DICT_PATH || path.join(ROOT, "app", "data", "dict.sqlite");
const DICT_BYTES = new Uint8Array(fs.readFileSync(DICT_PATH));

const SQL = await initSqlJs();
const scheduler = await FSRS.DefaultScheduler({ version: "FSRS-6", desiredRetention: 0.9 });

const fixedNow = () => new Date(2026, 11, 27, 12, 0, 0).getTime();

async function makeStorage({ dictBytes = DICT_BYTES, userBytes = null } = {}) {
  let persisted = userBytes;
  let persistCalls = 0;
  const storage = await SqlJsStorage.create({
    SQL,
    dictBytes,
    userBytes,
    scheduler,
    persistUser: async (bytes) => {
      persisted = bytes;
      persistCalls += 1;
    },
  });
  return {
    storage,
    getPersisted: () => persisted,
    getPersistCalls: () => persistCalls,
    reopen: async () => {
      const next = await SqlJsStorage.create({
        SQL,
        dictBytes,
        userBytes: persisted,
        scheduler,
        persistUser: async (bytes) => {
          persisted = bytes;
          persistCalls += 1;
        },
      });
      return next;
    },
  };
}

function queryDict(storage, sql, params = []) {
  const statement = storage.dictDb.prepare(sql);
  try {
    if (params.length) statement.bind(params);
    const rows = [];
    while (statement.step()) rows.push(statement.getAsObject());
    return rows;
  } finally {
    statement.free();
  }
}

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    console.log(`[ok] ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    results.push({ name, ok: false, error, ms: Date.now() - started });
    console.error(`[FAIL] ${name}\n`, error);
  }
}

/* ------------------------------------------------------------------ */

await test("domain: settings normalization and exam-date pacing", async () => {
  assert.deepEqual(normalizeSettings({ dailyNewWords: "999", dailyReviewLimit: -4, examDate: "2027-01-15" }), {
    dailyNewWords: 600,
    dailyReviewLimit: 1,
    dailyTaskLimit: 600,
    breakEvery: 0,
    examDate: "2027-01-15",
  });
  assert.deepEqual(normalizeSettings({ dailyNewWords: "bad", dailyReviewLimit: undefined, examDate: "not-a-date" }), {
    dailyNewWords: 20,
    dailyReviewLimit: 120,
    dailyTaskLimit: 600,
    breakEvery: 0,
    examDate: "",
  });
  assert.equal(normalizeSettings({ dailyNewWords: 600, dailyReviewLimit: 2000, dailyTaskLimit: 2000 }).dailyTaskLimit, 2000);
  assert.equal(normalizeSettings({ dailyTaskLimit: 99999 }).dailyTaskLimit, 2000);
  assert.equal(normalizeSettings({ dailyTaskLimit: "bad" }).dailyTaskLimit, 600);
  assert.equal(normalizeSettings({ breakEvery: 25 }).breakEvery, 25);
  assert.equal(normalizeSettings({ breakEvery: -5 }).breakEvery, 0);
  assert.equal(normalizeSettings({ breakEvery: 99999 }).breakEvery, 2000);
  assert.equal(normalizeSettings({ breakEvery: "bad" }).breakEvery, 0);
  assert.deepEqual(normalizeSidebarCards(undefined), DEFAULT_SIDEBAR_CARDS);
  assert.deepEqual(
    normalizeSidebarCards({
      dailyPlan: false,
      etymology: false,
      nextReview: "no",
      howItWorks: false,
      deckSelector: false,
    }),
    {
      dailyPlan: false,
      etymology: false,
      nextReview: true,
      howItWorks: false,
      deckSelector: false,
    },
  );

  const now = fixedNow();
  assert.equal(calendarDaysUntil("2027-01-06", now), 10);
  assert.equal(calendarDaysUntil("2026-12-27", now), 0);
  assert.equal(calendarDaysUntil("2026-12-20", now), -7);
  assert.equal(calendarDaysUntil("2026-02-30", now), null);
  assert.equal(calendarDaysUntil("", now), null);

  assert.deepEqual(calculateNewTarget({ examDate: "", nowMs: now, remainingNew: 100, configuredNew: 20 }), {
    target: 20,
    daysLeft: null,
    mode: "fixed",
  });
  assert.deepEqual(calculateNewTarget({ examDate: "2027-01-06", nowMs: now, remainingNew: 100, configuredNew: 20 }), {
    target: 10,
    daysLeft: 10,
    mode: "exam",
  });
  assert.deepEqual(calculateNewTarget({ examDate: "2027-01-01", nowMs: now, remainingNew: 100, configuredNew: 20 }), {
    target: 20,
    daysLeft: 5,
    mode: "exam",
  });
  assert.equal(calculateNewTarget({ examDate: "2026-12-31", nowMs: now, remainingNew: 500, configuredNew: 20 }).target, 125);
  assert.equal(calculateNewTarget({ examDate: "2026-12-31", nowMs: now, remainingNew: 3000, configuredNew: 20 }).target, 600);
  assert.deepEqual(STUDY_PRESETS.sprint600, { dailyNewWords: 600, dailyReviewLimit: 600, dailyTaskLimit: 600 });
  assert.equal(calculateNewTarget({ examDate: "2026-12-27", nowMs: now, remainingNew: 100, configuredNew: 20 }).mode, "fixed");
  assert.equal(calculateNewTarget({ examDate: "2026-12-20", nowMs: now, remainingNew: 100, configuredNew: 20 }).mode, "fixed");
  assert.equal(calculateNewTarget({ examDate: "2027-01-06", nowMs: now, remainingNew: 0, configuredNew: 20 }).mode, "fixed");
  assert.equal(formatInterval(30 * 1000), "<1 分钟");
  assert.equal(formatInterval(600 * 1000), "10 分钟");
  assert.equal(formatInterval(2 * 3600 * 1000), "2 小时");
  assert.equal(formatInterval(86400 * 1000), "1 天");
  assert.equal(normalizeDeckId("cet4"), "cet4");
  assert.equal(normalizeDeckId("ielts"), "ielts");
  assert.equal(normalizeDeckId("unknown"), "all");
  assert.equal(normalizeDeckId(undefined), "all");
  assert.equal(
    normalizeDeckId("kaoyan", [{ id: "all" }, { id: "kaoyan" }]),
    "kaoyan",
  );
  assert.equal(sourceLabel("ai"), "AI 生成");
  assert.equal(posLabel("name"), "专名");
  assert.equal(posLabel("prep"), "介词");

  assert.deepEqual(normalizeAiConfig(), DEFAULT_AI_CONFIG);
  assert.deepEqual(
    normalizeAiConfig({
      apiKey: "  sk-test-value  ",
      baseUrl: "https://api.example.com/v1/",
      model: " test-model ",
      enabled: true,
    }),
    {
      apiKey: "sk-test-value",
      baseUrl: "https://api.example.com/v1",
      model: "test-model",
      enabled: true,
    },
  );
  assert.equal(normalizeAiConfig({ services: { memoryHooks: true } }).enabled, true);
  assert.equal(normalizeAiConfig({ services: { memoryHooks: false } }).enabled, false);
  assert.equal(normalizeAiConfig({ enabled: "true" }).enabled, false);
  assert.equal(isValidAiBaseUrl("api.example.com"), true);
  assert.equal(isValidAiBaseUrl("https://api.example.com/v1/"), true);
  assert.equal(isValidAiBaseUrl("file:///etc/passwd"), false);
  assert.equal(isValidAiBaseUrl("https://user:pass@api.example.com"), false);
  assert.equal(isValidAiBaseUrl("https://api.example.com/v1?target=other"), false);
  assert.equal(normalizeAiConfig({ baseUrl: "file:///etc/passwd" }).baseUrl, "file:///etc/passwd");
  assert.equal(normalizeAiConfig({ baseUrl: "javascript:alert(1)" }).baseUrl, "javascript:alert(1)");
  assert.equal(normalizeAiConfig({ baseUrl: "api.example.com/v1/" }).baseUrl, "https://api.example.com/v1");
  assert.equal(normalizeAiConfig({ apiKey: "x".repeat(600) }).apiKey.length, 512);

  assert.deepEqual(DEFAULT_ONBOARDING, { totalCards: 20, breakEvery: 10 });
  const startSettings = {
    dailyNewWords: 20,
    dailyReviewLimit: 120,
    dailyTaskLimit: 600,
    breakEvery: 0,
    examDate: "",
  };
  assert.deepEqual(onboardingSettings(startSettings, { totalCards: 100, breakEvery: 25 }), {
    dailyNewWords: 100,
    dailyReviewLimit: 120,
    dailyTaskLimit: 100,
    breakEvery: 25,
    examDate: "",
  });
  assert.deepEqual(onboardingSettings(startSettings, { totalCards: 600, breakEvery: 50 }), {
    dailyNewWords: 600,
    dailyReviewLimit: 600,
    dailyTaskLimit: 600,
    breakEvery: 50,
    examDate: "",
  });
  assert.deepEqual(onboardingSettings(startSettings, { totalCards: 1, breakEvery: 10 }), {
    dailyNewWords: 1,
    dailyReviewLimit: 120,
    dailyTaskLimit: 1,
    breakEvery: 0,
    examDate: "",
  });
  assert.equal(onboardingSettings(startSettings, { totalCards: 100, breakEvery: 100 }).breakEvery, 99);
  assert.equal(onboardingSettings(startSettings, { totalCards: 1000, breakEvery: 200 }).dailyNewWords, 600);
  assert.equal(onboardingSettings(startSettings, { totalCards: 1000, breakEvery: 200 }).dailyReviewLimit, 1000);
  assert.equal(shouldPauseForBreak({ completedToday: 10, breakEvery: 10, remainingCards: 5 }), true);
  assert.equal(shouldPauseForBreak({ completedToday: 10, breakEvery: 10, remainingCards: 0 }), false);
  assert.equal(shouldPauseForBreak({ completedToday: 10, breakEvery: 0, remainingCards: 5 }), false);
  assert.equal(shouldPauseForBreak({ completedToday: 15, breakEvery: 10, remainingCards: 5 }), false);
  assert.equal(shouldPauseForBreak({ completedToday: 0, breakEvery: 10, remainingCards: 5 }), false);
});

await test("dictionary metadata and initial 20-new-card queue", async () => {
  const { storage } = await makeStorage();
  const info = storage.getDictionaryInfo();
  assert.equal(info.dataVersion, "exam-index-v2");
  assert.equal(info.lexemeCount, 12085);
  assert.equal(info.coreLexemeCount, 8000);
  assert.equal(info.wordlistAddedLexemes, 4085);
  assert.deepEqual(
    Object.fromEntries(info.decks.map((deck) => [deck.id, deck.count])),
    { all: 12085, cet4: 4544, cet6: 3991, ielts: 5275, kaoyan: 5045 },
  );
  assert.equal("experiment" in info, false);
  assert.equal(info.aiEnrichment.covered_lexemes, 9193);
  assert.equal(info.aiEnrichment.dict_parts_lexemes, 3146);
  assert.equal(info.aiEnrichment.ai_parts_lexemes, 348);
  assert.equal(info.aiEnrichment.whole_word_lexemes, 5699);
  assert.equal(info.aiEnrichment.pending_parts_lexemes, 2892);
  assert.equal(info.aiEnrichment.wordlist_definition_lexemes, 1);
  assert.equal(info.aiEnrichment.total_lexemes, 12085);
  assert.equal("ai_analysis_lexemes" in info.aiEnrichment, false);
  assert.equal(info.attribution.kaikki.license, "CC BY-SA 4.0");
  assert.equal(info.attribution.english_vocabulary.license, "BSD-3-Clause");

  const now = fixedNow();
  const plan = await storage.getTodayQueue(now, { newTarget: 20, reviewLimit: 120 });
  assert.equal(plan.queue.length, 20);
  assert.ok(plan.queue.every((item) => item.type === "new"));
  assert.equal(plan.queue.some((item) => "experimentGroup" in item.lexeme), false);
  assert.equal(plan.dueTotal, 0);
  assert.equal(plan.newQueued, 20);
  assert.equal(plan.introducedToday, 0);
  assert.equal(plan.remainingNew, 12085);
  assert.equal(plan.totalLexemes, 12085);
  assert.equal(plan.duePostponed, 0);

  const first = plan.queue[0];
  assert.ok(Array.isArray(first.lexeme.parts), "queue item lexeme must include its word parts");
  assert.ok(Array.isArray(first.lexeme.etymology), "queue item lexeme must include its etymology links");
  const lexeme = await storage.getLexeme("consider:v:1");
  assert.equal(lexeme.key, "consider:v:1");
  assert.equal(lexeme.memoryHook, "");
  assert.equal(lexeme.definitionCnSource, "ecdict");
  assert.ok(lexeme.examples.length >= 1);
  assert.ok(lexeme.etymology.length >= 2);
  assert.ok(lexeme.etymology.every((link) => link.source === "dict"));
  storage.close();
});

await test("runtime dictionaries: compressed full, bootstrap queue and background upgrade", async () => {
  const runtimeGz = fs.readFileSync(path.join(ROOT, "app", "data", "dict.runtime.sqlite.gz"));
  const bootstrapGz = fs.readFileSync(path.join(ROOT, "app", "data", "dict.bootstrap.sqlite.gz"));
  assert.equal(runtimeGz[0], 0x1f);
  assert.equal(runtimeGz[1], 0x8b);
  assert.ok(
    runtimeGz.length < DICT_BYTES.length * 0.4,
    "runtime dictionary should cut the first-load payload substantially",
  );
  assert.ok(bootstrapGz.length < 1024 * 1024, "bootstrap dictionary should stay small");
  const runtimeBytes = new Uint8Array(zlib.gunzipSync(runtimeGz));
  const bootstrapBytes = new Uint8Array(zlib.gunzipSync(bootstrapGz));

  const runtime = await makeStorage({ dictBytes: runtimeBytes });
  try {
    const info = runtime.storage.getDictionaryInfo();
    assert.equal(info.lexemeCount, 12085);
    assert.deepEqual(
      Object.fromEntries(info.decks.map((deck) => [deck.id, deck.count])),
      { all: 12085, cet4: 4544, cet6: 3991, ielts: 5275, kaoyan: 5045 },
    );
    assert.equal(
      queryDict(runtime.storage, "SELECT count(*) AS count FROM sqlite_master WHERE name = 'wordlist_entry'")[0]
        .count,
      0,
    );
    const consider = await runtime.storage.getLexeme("consider:v:1");
    assert.equal(consider.definitionCnFull, consider.definitionCn);
    assert.ok(consider.etymology.length >= 2);
    assert.ok(consider.examples.length >= 1);

    const bootstrap = await makeStorage({ dictBytes: bootstrapBytes });
    try {
      const bootInfo = bootstrap.storage.getDictionaryInfo();
      assert.deepEqual(
        Object.fromEntries(bootInfo.decks.map((deck) => [deck.id, deck.count])),
        { all: 12085, cet4: 4544, cet6: 3991, ielts: 5275, kaoyan: 5045 },
      );
      for (const deck of ["all", "cet4", "cet6", "ielts", "kaoyan"]) {
        const bootPlan = await bootstrap.storage.getTodayQueue(fixedNow(), {
          newTarget: 600,
          reviewLimit: 600,
          taskLimit: 600,
          deck,
        });
        const fullPlan = await runtime.storage.getTodayQueue(fixedNow(), {
          newTarget: 600,
          reviewLimit: 600,
          taskLimit: 600,
          deck,
        });
        assert.equal(bootPlan.queue.length, 600, `${deck} bootstrap queue should be complete`);
        assert.deepEqual(
          bootPlan.queue.map((item) => item.key),
          fullPlan.queue.map((item) => item.key),
          `${deck} bootstrap queue should match the full dictionary`,
        );
        assert.ok(bootPlan.queue.every((item) => Array.isArray(item.lexeme.etymology)));
      }

      const hydrated = new Set(
        queryDict(bootstrap.storage, "SELECT lexeme_key FROM boot_scope").map((row) => row.lexeme_key),
      );
      const missing = queryDict(runtime.storage, "SELECT key FROM lexeme ORDER BY frequency DESC").find(
        (row) => !hydrated.has(row.key),
      ).key;
      let release;
      const fullPromise = new Promise((resolve) => {
        release = resolve;
      });
      const promoted = bootstrap.storage.promoteToFullDictionary(fullPromise);
      let settled = false;
      const pending = bootstrap.storage.getLexeme(missing).then((lexeme) => {
        settled = true;
        return lexeme;
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(settled, false, "unseeded words should wait for the full dictionary");
      release(runtimeBytes);
      await promoted;
      const promotedLexeme = await pending;
      assert.equal(settled, true);
      assert.equal(promotedLexeme.key, missing);
      assert.ok(promotedLexeme.word);
      assert.equal(
        (await bootstrap.storage.getTodayQueue(fixedNow(), {
          newTarget: 600,
          reviewLimit: 600,
          taskLimit: 600,
          deck: "cet6",
        })).queue.length,
        600,
      );
    } finally {
      bootstrap.storage.close();
    }
  } finally {
    runtime.storage.close();
  }
});

await test("static server serves embedded assets and PWA files", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "app", "manifest.webmanifest"), "utf8"));
  assert.equal(manifest.name, "忘荃 · 背单词");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "./");
  assert.equal(manifest.scope, "./");
  assert.deepEqual(
    manifest.icons.map((icon) => [icon.sizes, icon.type]),
    [
      ["192x192", "image/png"],
      ["512x512", "image/png"],
    ],
  );
  for (const icon of manifest.icons) {
    assert.ok(fs.existsSync(path.join(ROOT, "app", icon.src)), `${icon.src} must exist`);
  }
  const serviceWorker = fs.readFileSync(path.join(ROOT, "app", "sw.js"), "utf8");
  assert.match(serviceWorker, /wangquan-shell-v5/);
  assert.match(serviceWorker, /\.\/ai-core\.js/);
  assert.match(serviceWorker, /CACHE_DICTIONARY/);
  assert.match(serviceWorker, /fetchDictionary/);
  assert.match(serviceWorker, /dict\.runtime\.sqlite\.gz/);
  assert.match(serviceWorker, /dict\.bootstrap\.sqlite\.gz/);
  assert.match(serviceWorker, /cacheProvidedDictionary/);
  assert.match(serviceWorker, /request\.mode === "navigate"/);
  const html = fs.readFileSync(path.join(ROOT, "app", "index.html"), "utf8");
  assert.match(html, /<link rel="manifest" href="\.\/manifest\.webmanifest"/);
  assert.match(html, /id="pwa-install-section"/);
  assert.match(html, /id="ai-runtime-note"/);
  assert.match(html, /id="info-ai-runtime-note"/);

  const assets = new Map([
    ["index.html", Buffer.from("<!doctype html><title>忘荃测试</title>")],
    ["app.js", Buffer.from("console.log('embedded asset');")],
    ["manifest.webmanifest", Buffer.from(JSON.stringify(manifest))],
    ["data/example.bin", Buffer.from([0, 1, 2, 255])],
  ]);
  const appServer = await startServer({ port: 0, host: "127.0.0.1", assets });
  try {
    const index = await fetch(`${appServer.url}/`);
    assert.equal(index.status, 200);
    assert.equal(index.headers.get("x-word-origin-app"), "word-origin");
    assert.match(index.headers.get("content-type"), /text\/html/);
    assert.match(await index.text(), /忘荃测试/);
    const script = await fetch(`${appServer.url}/app.js`);
    assert.equal(script.status, 200);
    assert.match(script.headers.get("content-type"), /text\/javascript/);
    assert.match(await script.text(), /embedded asset/);
    const manifestResponse = await fetch(`${appServer.url}/manifest.webmanifest`);
    assert.equal(manifestResponse.status, 200);
    assert.match(manifestResponse.headers.get("content-type"), /application\/manifest\+json/);
    assert.equal((await manifestResponse.json()).short_name, "忘荃");
    const binary = await fetch(`${appServer.url}/data/example.bin`);
    assert.equal(binary.status, 200);
    assert.deepEqual([...new Uint8Array(await binary.arrayBuffer())], [0, 1, 2, 255]);
    const head = await fetch(`${appServer.url}/app.js`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    assert.equal((await fetch(`${appServer.url}/missing.txt`)).status, 404);
    assert.equal((await fetch(`${appServer.url}/api/ai/memory-hook`)).status, 405);
  } finally {
    await appServer.close();
  }
});

await test("exam decks strictly scope new cards, due reviews, daily counts and logs", async () => {
  const { storage } = await makeStorage();
  const now = fixedNow();
  const expectedCounts = { all: 12085, cet4: 4544, cet6: 3991, ielts: 5275, kaoyan: 5045 };
  for (const [deck, count] of Object.entries(expectedCounts)) {
    const counts = await storage.getCounts(now, { deck });
    assert.equal(counts.lexemeTotal, count);
    assert.equal(counts.remainingNew, count);
  }

  const scopeMembers = Object.fromEntries(
    ["cet4", "cet6", "ielts", "kaoyan"].map((deck) => [
      deck,
      new Set(
        queryDict(storage, "SELECT lexeme_key FROM wordlist_member WHERE wordlist_id = ?", [deck])
          .map((row) => row.lexeme_key),
      ),
    ]),
  );
  const allMembers = new Set(
    queryDict(storage, "SELECT key FROM lexeme").map((row) => row.key),
  );
  for (const deck of ["all", "cet4", "cet6", "ielts", "kaoyan"]) {
    const plan = await storage.getTodayQueue(now, {
      newTarget: 600,
      reviewLimit: 600,
      taskLimit: 600,
      deck,
    });
    assert.equal(plan.deck, deck);
    assert.equal(plan.queue.length, 600);
    assert.equal(plan.totalLexemes, expectedCounts[deck]);
    const allowed = deck === "all" ? allMembers : scopeMembers[deck];
    assert.ok(
      plan.queue.every((item) => allowed.has(item.key)),
      `${deck} queue leaked a word outside its word-list membership`,
    );
  }

  // appear belongs to the complete CET4 and IELTS lists, but not CET6.  Its
  // card and log must not appear in CET6, including after it becomes due.
  const appear = await storage.getLexeme("appear:v:1");
  assert.equal(scopeMembers.cet4.has(appear.key), true);
  assert.equal(scopeMembers.ielts.has(appear.key), true);
  assert.equal(scopeMembers.cet6.has(appear.key), false);
  const saved = await storage.saveReview({
    lexemeKey: appear.key,
    rating: 1,
    now,
    elapsedMs: 1200,
    queueType: "new",
  });
  const cet4Counts = await storage.getCounts(now + 1000, { deck: "cet4" });
  const cet6Counts = await storage.getCounts(now + 1000, { deck: "cet6" });
  const ieltsCounts = await storage.getCounts(now + 1000, { deck: "ielts" });
  assert.equal(cet4Counts.introducedToday, 1);
  assert.equal(cet4Counts.introducedTotal, 1);
  assert.equal(cet4Counts.remainingNew, 4543);
  assert.equal(cet6Counts.introducedToday, 0);
  assert.equal(cet6Counts.introducedTotal, 0);
  assert.equal(cet6Counts.remainingNew, 3991);
  assert.equal(ieltsCounts.introducedToday, 1);
  assert.equal(ieltsCounts.remainingNew, 5274);
  assert.deepEqual((await storage.getTodayLogs(now + 1000, { deck: "cet4" })).map((log) => log.lexemeKey), [
    appear.key,
  ]);
  assert.deepEqual((await storage.getTodayLogs(now + 1000, { deck: "ielts" })).map((log) => log.lexemeKey), [
    appear.key,
  ]);
  assert.deepEqual((await storage.getTodayLogs(now + 1000, { deck: "cet6" })).map((log) => log.lexemeKey), []);

  const dueAt = Date.parse(saved.card.dueAt) + 1500;
  const cet4Due = await storage.getTodayQueue(dueAt, {
    newTarget: 20,
    reviewLimit: 120,
    deck: "cet4",
  });
  const cet6Due = await storage.getTodayQueue(dueAt, {
    newTarget: 20,
    reviewLimit: 120,
    deck: "cet6",
  });
  assert.equal(cet4Due.dueTotal, 1);
  assert.equal(cet4Due.queue[0].type, "review");
  assert.equal(cet4Due.queue[0].key, appear.key);
  assert.equal(cet6Due.dueTotal, 0);
  assert.equal(cet6Due.queue.some((item) => item.key === appear.key), false);
  storage.close();
});

await test("word-list index: full imported scopes, phrases, source labels and shared progress", async () => {
  const { storage } = await makeStorage();
  const now = fixedNow();
  const info = storage.getDictionaryInfo();
  const expectedScopes = {
    cet4: { count: 4544, rowCount: 7508, lookupCount: 4544, excludedCount: 0, unmatchedCount: 0 },
    cet6: { count: 3991, rowCount: 5651, lookupCount: 3991, excludedCount: 0, unmatchedCount: 0 },
    ielts: { count: 5275, rowCount: 7002, lookupCount: 5275, excludedCount: 0, unmatchedCount: 0 },
    kaoyan: { count: 5045, rowCount: 9602, lookupCount: 5046, excludedCount: 1, unmatchedCount: 0 },
  };
  const members = {};
  for (const [id, expected] of Object.entries(expectedScopes)) {
    const deck = info.decks.find((item) => item.id === id);
    assert.equal(deck.kind, "external-list");
    assert.equal(deck.count, expected.count);
    assert.equal(deck.rowCount, expected.rowCount);
    assert.equal(deck.lookupCount, expected.lookupCount);
    assert.equal(deck.excludedCount, expected.excludedCount);
    assert.equal(deck.unmatchedCount, expected.unmatchedCount);
    assert.equal(deck.sourceLicense, "BSD-3-Clause");
    members[id] = new Set(
      queryDict(storage, "SELECT lexeme_key FROM wordlist_member WHERE wordlist_id = ?", [id])
        .map((row) => row.lexeme_key),
    );
    assert.equal(members[id].size, expected.count);
  }
  assert.ok(members.cet4.has("Christian:n:1"));
  assert.ok(members.cet6.has("Christian:n:1"));
  assert.ok(members.ielts.has("Christian:n:1"));
  assert.ok(members.kaoyan.has("Christian:n:1"));
  assert.ok(members.cet4.has("appear:v:1"));
  assert.ok(members.ielts.has("appear:v:1"));
  assert.equal(members.cet6.has("appear:v:1"), false);
  assert.ok(members.cet4.has("reader:n:1"));
  assert.ok(members.kaoyan.has("reader:n:1"));

  const plan = await storage.getTodayQueue(now, {
    newTarget: 20,
    reviewLimit: 120,
    deck: "ielts",
  });
  assert.equal(plan.deck, "ielts");
  assert.equal(plan.totalLexemes, 5275);
  assert.equal(plan.queue.length, 20);
  assert.ok(plan.queue.every((item) => members.ielts.has(item.key)));

  const excluded = queryDict(
    storage,
    "SELECT match_type, lexeme_key FROM wordlist_entry " +
      "WHERE wordlist_id = 'kaoyan' AND lookup_word = 'a.'",
  );
  assert.deepEqual(
    excluded.map((row) => [row.match_type, row.lexeme_key]),
    [["excluded", null]],
  );
  const resumalias = queryDict(
    storage,
    "SELECT lexeme_key FROM wordlist_entry " +
      "WHERE wordlist_id = 'kaoyan' AND raw_word = 'resumé'",
  );
  assert.deepEqual(resumalias.map((row) => row.lexeme_key), ["resume:v:1"]);
  const vs = queryDict(
    storage,
    "SELECT lexeme_key, match_type FROM wordlist_entry " +
      "WHERE wordlist_id = 'kaoyan' AND raw_word = 'vs.'",
  );
  assert.deepEqual(vs.map((row) => [row.lexeme_key, row.match_type]), [["vs.:prep:1", "added"]]);

  const core = await storage.getLexeme("core:n:1");
  assert.equal(core.word, "core");
  assert.equal(core.partsStatus, "pending");
  assert.deepEqual(core.parts, []);
  assert.match(core.definitionCn, /核心/);
  assert.equal(core.originExplanation, "");
  const june = await storage.getLexeme("June:name:1");
  assert.match(june.definitionCn, /六月/);
  const to = await storage.getLexeme("to:prep:1");
  assert.match(to.definitionEn, /direction of/i);
  assert.doesNotMatch(to.definitionEn, /exponentiation|raised to the power/i);
  const versus = await storage.getLexeme("vs.:prep:1");
  assert.match(versus.definitionCn, /对/);
  assert.equal(versus.partsStatus, "pending");

  // IELTS keeps its phrases.  One phrase is absent from ECDICT and kaikki and
  // must carry a visible word-list definition source instead of pretending to
  // be an ECDICT gloss.
  const phrase = await storage.getLexeme("a calculated crime:phrase:1");
  assert.equal(phrase.word, "a calculated crime");
  assert.equal(phrase.definitionCn, "有预谋的犯罪");
  assert.equal(phrase.definitionCnSource, "wordlist");
  assert.equal(phrase.definitionEn, "");
  assert.equal(phrase.phonetic, "");
  assert.deepEqual(phrase.examples, []);
  assert.deepEqual(phrase.etymology, []);
  assert.equal(phrase.partsStatus, "pending");
  assert.deepEqual(
    queryDict(storage, "SELECT wordlist_id FROM wordlist_member WHERE lexeme_key = ?", [phrase.key])
      .map((row) => row.wordlist_id),
    ["ielts"],
  );
  const phraseKeys = queryDict(storage, "SELECT key FROM lexeme WHERE instr(word, ' ') > 0")
    .map((row) => row.key);
  assert.equal(phraseKeys.length, 20);
  assert.ok(phraseKeys.every((key) => members.ielts.has(key)));

  // The same lexeme and its FSRS card are shared by every scope that contains it.
  await storage.saveReview({
    lexemeKey: "consider:v:1",
    rating: 3,
    now,
    elapsedMs: 800,
    queueType: "new",
  });
  for (const deck of ["all", "cet4", "kaoyan"]) {
    const counts = await storage.getCounts(now + 1000, { deck });
    assert.equal(counts.introducedToday, 1);
    assert.equal((await storage.getCards()).length, 1);
    const logs = await storage.getTodayLogs(now + 1000, { deck });
    assert.deepEqual(logs.map((log) => log.lexemeKey), ["consider:v:1"]);
  }
  storage.close();
});

await test("memory hooks are per-browser AI cache: save, queue merge, reopen and reset preservation", async () => {
  const memory = await makeStorage();
  const now = fixedNow();
  assert.equal(memory.storage.getMemoryHookTargets("cet4").length, 4544);
  assert.equal(memory.storage.getMemoryHookTargets("all").length, 12085);
  assert.equal((await memory.storage.getLexeme("appear:v:1")).memoryHook, "");
  await assert.rejects(memory.storage.saveMemoryHook("appear:v:1", "   "), TypeError);
  const saved = await memory.storage.saveMemoryHook("appear:v:1", "a pear 出现在桌上，就是 appear 出现。", {
    model: "test-model",
    now,
  });
  assert.equal(saved.memoryHook, "a pear 出现在桌上，就是 appear 出现。");
  const lexeme = await memory.storage.getLexeme("appear:v:1");
  assert.equal(lexeme.memoryHook, "a pear 出现在桌上，就是 appear 出现。");
  assert.equal(lexeme.memoryHookSource, "ai");
  assert.equal(memory.storage.getMemoryHookTargets("all").length, 12084);
  assert.equal(memory.storage.getMemoryHookTargets("cet4").length, 4543);
  assert.equal(memory.storage.getMemoryHookTargets("cet6").some((item) => item.key === "appear:v:1"), false);

  const plan = await memory.storage.getTodayQueue(now, {
    newTarget: 2000,
    reviewLimit: 120,
    taskLimit: 2000,
    deck: "cet4",
  });
  const cachedCard = plan.queue.find((item) => item.key === "appear:v:1");
  assert.ok(cachedCard, "appear should be in the CET4 queue");
  assert.equal(cachedCard.lexeme.memoryHook, lexeme.memoryHook);

  const reopened = await memory.reopen();
  assert.equal((await reopened.getLexeme("appear:v:1")).memoryHook, lexeme.memoryHook);
  const concurrentTargets = reopened.getMemoryHookTargets("all").slice(0, 12);
  await Promise.all(
    concurrentTargets.map((target, index) =>
      reopened.saveMemoryHook(target.key, `并发生成的记忆钩子 ${index}`),
    ),
  );
  const afterConcurrent = await memory.reopen();
  for (let index = 0; index < concurrentTargets.length; index += 1) {
    assert.equal(
      (await afterConcurrent.getLexeme(concurrentTargets[index].key)).memoryHook,
      `并发生成的记忆钩子 ${index}`,
    );
  }
  afterConcurrent.close();
  await reopened.resetLearningData();
  assert.equal((await reopened.getLexeme("appear:v:1")).memoryHook, lexeme.memoryHook);
  reopened.close();
  memory.storage.close();
});

await test("origin explanations are cached per word, merged into cards, and preserved by reset", async () => {
  const memory = await makeStorage();
  const now = fixedNow();
  assert.equal((await memory.storage.getLexeme("appear:v:1")).originExplanation, "");
  await assert.rejects(memory.storage.saveOriginExplanation("appear:v:1", "   "), TypeError);
  const saved = await memory.storage.saveOriginExplanation(
    "appear:v:1",
    "根据词源链，appear 经中古英语 apare 来自拉丁语 apparere，原义为“出现、显现”。",
    { model: "test-model", now },
  );
  assert.match(saved.originExplanation, /appear/);
  const lexeme = await memory.storage.getLexeme("appear:v:1");
  assert.equal(lexeme.originExplanation, saved.originExplanation);
  assert.equal(lexeme.originExplanationSource, "ai");
  assert.equal(lexeme.memoryHook, "");

  const plan = await memory.storage.getTodayQueue(now, {
    newTarget: 2000,
    reviewLimit: 120,
    taskLimit: 2000,
    deck: "cet4",
  });
  const cachedCard = plan.queue.find((item) => item.key === "appear:v:1");
  assert.ok(cachedCard, "appear should be in the CET4 queue");
  assert.equal(cachedCard.lexeme.originExplanation, saved.originExplanation);
  assert.equal(cachedCard.lexeme.memoryHook, "");

  const reopened = await memory.reopen();
  assert.equal((await reopened.getLexeme("appear:v:1")).originExplanation, saved.originExplanation);
  await reopened.resetLearningData();
  assert.equal((await reopened.getLexeme("appear:v:1")).originExplanation, saved.originExplanation);
  reopened.close();
  memory.storage.close();
});

await test("first-use onboarding: history detection, target mapping, marker persistence and reset preservation", async () => {
  const memory = await makeStorage();
  const now = fixedNow();
  assert.equal(await memory.storage.hasLearningHistory(), false);
  const saved = await memory.storage.setSettings(
    onboardingSettings(await memory.storage.getSettings(), { totalCards: 60, breakEvery: 12 }),
  );
  assert.deepEqual(saved, {
    dailyNewWords: 60,
    dailyReviewLimit: 120,
    dailyTaskLimit: 60,
    breakEvery: 12,
    examDate: "",
  });
  const marker = { version: 1, completedAt: "2026-12-27T11:00:00.000Z", totalCards: 60, breakEvery: 12 };
  await memory.storage.setPreference(ONBOARDING_KEY, marker);

  const reopened = await memory.reopen();
  assert.deepEqual(await reopened.getSettings(), saved);
  assert.deepEqual(await reopened.getPreference(ONBOARDING_KEY, null), marker);
  assert.equal(await reopened.hasLearningHistory(), false);
  const plan = await reopened.getTodayQueue(now, {
    newTarget: saved.dailyNewWords,
    reviewLimit: saved.dailyReviewLimit,
    taskLimit: saved.dailyTaskLimit,
  });
  assert.equal(plan.queue.length, 60);
  await reopened.saveReview({
    lexemeKey: plan.queue[0].key,
    rating: 3,
    now,
    elapsedMs: 800,
    queueType: "new",
  });
  assert.equal(await reopened.hasLearningHistory(), true);
  assert.equal(await reopened.getReviewStats().then((stats) => stats.reviews), 1);

  await reopened.resetLearningData();
  assert.equal(await reopened.hasLearningHistory(), false);
  assert.deepEqual(await reopened.getPreference(ONBOARDING_KEY, null), marker);
  reopened.close();
  memory.storage.close();
});

await test("FSRS-6 review saves full state, persists user.sqlite, and reopens", async () => {
  const now = fixedNow();
  const memory = await makeStorage();
  const { storage } = memory;
  const plan = await storage.getTodayQueue(now, { newTarget: 20, reviewLimit: 120 });
  const key = plan.queue[0].key;
  assert.equal(await storage.getCard(key), null);

  const saved = await storage.saveReview({
    lexemeKey: key,
    rating: 3,
    now,
    elapsedMs: 1840,
    queueType: "new",
  });
  assert.equal(saved.reviewLogId, 1);
  assert.equal(saved.card.state, 1);
  assert.equal(saved.card.reps, 1);
  assert.ok(Date.parse(saved.card.dueAt) > now);
  assert.equal(saved.revlog.rating, 3);
  assert.ok(memory.getPersistCalls() >= 1);
  assert.ok(memory.getPersisted().length > 0);

  const card = await storage.getCard(key);
  assert.equal(card.firstLearnedAt, now);
  assert.equal(card.lastRating, 3);
  assert.equal(card.taskType, "recognition");
  assert.equal(card.paramVersion, PARAM_VERSION);
  assert.deepEqual(card.card, saved.card);

  const logs = await storage.getTodayLogs(now);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].lexemeKey, key);
  assert.equal(logs[0].rating, 3);
  assert.equal(logs[0].elapsedMs, 1840);
  assert.equal(logs[0].queueType, "new");
  assert.equal("experimentGroup" in logs[0], false);

  const planAfter = await storage.getTodayQueue(now + 1000, { newTarget: 20, reviewLimit: 120 });
  assert.equal(planAfter.introducedToday, 1);
  assert.equal(planAfter.newQueued, 19);
  assert.equal(planAfter.queue.length, 19);
  assert.equal(planAfter.queue[0].key, plan.queue[1].key);

  await storage.setSettings({ dailyNewWords: 20, dailyReviewLimit: 90, examDate: "" });
  const reopened = await memory.reopen();
  assert.deepEqual((await reopened.getCard(key)).card, saved.card);
  assert.equal((await reopened.getTodayLogs(now)).length, 1);
  assert.equal((await reopened.getSettings()).dailyReviewLimit, 90);

  // Full state snapshots in the log (plan schema) include both before and after.
  const exported = await reopened.exportData();
  const rawLog = exported.data.reviewLogs[0];
  assert.equal(JSON.parse(rawLog.state_after).dueAt, saved.card.dueAt);
  assert.equal(JSON.parse(rawLog.state_before).state, 0);
  assert.equal(JSON.parse(rawLog.state_before).cardId, saved.revlog.cardId);
  assert.equal(rawLog.param_version, PARAM_VERSION);
  reopened.close();
  storage.close();
});

await test("rating previews map Again/Hard/Good/Easy to increasing intervals", async () => {
  const now = fixedNow();
  const { storage } = await makeStorage();
  const card = await scheduler.newCard({ now: new Date(now) });
  const previews = storage.previewRatings(card, now);
  assert.deepEqual(previews.map((item) => item.grade), [1, 2, 3, 4]);
  const dueAts = previews.map((item) => item.dueAt);
  assert.ok(dueAts.every((value) => value > now));
  assert.ok(dueAts[0] < dueAts[2] && dueAts[2] < dueAts[3]);
  assert.ok(dueAts[1] <= dueAts[2]);
  assert.equal(previews[0].grade, FSRS.Rating.Again);
  assert.equal(previews[3].grade, FSRS.Rating.Easy);
  storage.close();
});

await test("learning-step Again returns as a due review after its interval", async () => {
  const now = fixedNow();
  const { storage } = await makeStorage();
  const plan = await storage.getTodayQueue(now, { newTarget: 20, reviewLimit: 120 });
  const key = plan.queue[0].key;
  const again = await storage.saveReview({
    lexemeKey: key,
    rating: 1,
    now,
    elapsedMs: 2200,
    queueType: "new",
  });
  const dueAt = Date.parse(again.card.dueAt);
  assert.ok(dueAt > now && dueAt - now <= 2 * 60 * 1000);
  assert.equal(again.card.lapses >= 0, true);

  const notYet = await storage.getTodayQueue(now + 1000, { newTarget: 20, reviewLimit: 120 });
  assert.equal(notYet.dueTotal, 0);
  assert.equal(notYet.queue.some((item) => item.key === key), false);
  assert.equal(notYet.newQueued, 19);

  const dueTime = dueAt + 1500;
  const withAgainDue = await storage.getTodayQueue(dueTime, { newTarget: 20, reviewLimit: 120 });
  assert.equal(withAgainDue.dueTotal, 1);
  assert.equal(withAgainDue.queue[0].type, "review");
  assert.equal(withAgainDue.queue[0].key, key);
  assert.equal(withAgainDue.queue[0].card.reps, 1);
  assert.equal(withAgainDue.reviewsDoneToday, 0); // the first exposure was a new-card rating

  const second = await storage.saveReview({
    lexemeKey: key,
    rating: 3,
    now: dueTime,
    elapsedMs: 900,
    queueType: "review",
  });
  assert.equal(second.card.reps, 2);
  assert.equal(second.reviewLogId, 2);
  assert.equal(second.beforeCard.cardId, again.card.cardId);
  const logs = await storage.getTodayLogs(dueTime);
  assert.deepEqual(logs.map((log) => log.queueType), ["new", "review"]);
  assert.equal((await storage.getTodayQueue(dueTime, { newTarget: 20, reviewLimit: 120 })).reviewsDoneToday, 1);
  storage.close();
});

await test("daily new-word quota resets on the next local day", async () => {
  const day1 = new Date(2026, 11, 27, 12, 0, 0).getTime();
  const day2 = new Date(2026, 11, 28, 12, 0, 0).getTime();
  const { storage } = await makeStorage();
  const plan1 = await storage.getTodayQueue(day1, { newTarget: 20, reviewLimit: 120 });
  for (let index = 0; index < 20; index += 1) {
    const item = plan1.queue[index];
    await storage.saveReview({
      lexemeKey: item.key,
      rating: 3,
      now: day1 + index * 2000,
      elapsedMs: 1000 + index,
      queueType: "new",
    });
  }
  const sameDay = await storage.getTodayQueue(day1 + 60_000, { newTarget: 20, reviewLimit: 120 });
  assert.equal(sameDay.introducedToday, 20);
  assert.equal(sameDay.newQuota, 0);
  assert.equal(sameDay.newQueued, 0);
  assert.equal(sameDay.queue.length, 0);
  assert.equal(sameDay.remainingNew, 12065);
  assert.equal(sameDay.totalCards, 20);

  const nextDay = await storage.getTodayQueue(day2, { newTarget: 20, reviewLimit: 120 });
  assert.equal(nextDay.introducedToday, 0);
  assert.equal(nextDay.newQueued, 20);
  assert.equal(nextDay.dueTotal, 20);
  assert.equal(nextDay.dueQueued, 20);
  assert.equal(nextDay.queue.length, 40);
  assert.ok(nextDay.queue.slice(0, 20).every((item) => item.type === "review"));
  assert.ok(nextDay.queue.slice(20).every((item) => item.type === "new"));
  // Queue title/order: the most overdue review comes first.
  const dueTimes = nextDay.queue.slice(0, 20).map((item) => Date.parse(item.card.dueAt));
  assert.deepEqual(dueTimes, [...dueTimes].sort((a, b) => a - b));
  storage.close();
});

await test("daily review cap truncates due cards and carries the rest forward", async () => {
  const now = fixedNow();
  const later = now + 20 * 60 * 1000;
  const { storage } = await makeStorage();
  const plan = await storage.getTodayQueue(now, { newTarget: 20, reviewLimit: 120 });
  for (let index = 0; index < 3; index += 1) {
    await storage.saveReview({
      lexemeKey: plan.queue[index].key,
      rating: 3,
      now: now + index * 1000,
      queueType: "new",
    });
  }
  const capped = await storage.getTodayQueue(later, { newTarget: 1, reviewLimit: 2 });
  assert.equal(capped.dueTotal, 3);
  assert.equal(capped.dueQueued, 2);
  assert.equal(capped.duePostponed, 1);
  assert.equal(capped.reviewAllowance, 2);
  assert.equal(capped.queue.filter((item) => item.type === "review").length, 2);
  assert.equal(capped.queue.some((item) => item.type === "new"), false); // today's new quota is already spent

  const firstReview = capped.queue[0];
  await storage.saveReview({
    lexemeKey: firstReview.key,
    rating: 3,
    now: later,
    queueType: "review",
  });
  const afterOne = await storage.getTodayQueue(later + 1000, { newTarget: 1, reviewLimit: 2 });
  assert.equal(afterOne.reviewsDoneToday, 1);
  assert.equal(afterOne.reviewAllowance, 1);
  assert.equal(afterOne.dueTotal, 2);
  assert.equal(afterOne.dueQueued, 1);
  assert.equal(afterOne.duePostponed, 1);
  assert.equal((await storage.getTodayLogs(later + 1000)).length, 4);
  storage.close();
});

await test("same-root new words are preferred when root_index has shared roots", async () => {
  const now = fixedNow();
  const { storage } = await makeStorage();
  const cet4Members = new Set(
    queryDict(storage, "SELECT lexeme_key FROM wordlist_member WHERE wordlist_id = 'cet4'")
      .map((row) => row.lexeme_key),
  );
  await storage.saveReview({ lexemeKey: "reader:n:1", rating: 3, now, queueType: "new" });
  const plan = await storage.getTodayQueue(now + 1000, {
    newTarget: 600,
    reviewLimit: 600,
    taskLimit: 600,
    deck: "cet4",
  });
  assert.equal(plan.newQueued, 599);
  assert.equal(plan.queue[0].type, "new");
  const siblings = await storage.getRootSiblings("read", "reader:n:1");
  assert.deepEqual(siblings.map((item) => item.key), [
    "reading:n:2",
    "readily:adv:1",
    "misread:v:1",
  ]);
  const siblingsInCet4 = siblings
    .map((item) => item.key)
    .filter((key) => cet4Members.has(key));
  assert.deepEqual(siblingsInCet4, ["reading:n:2", "readily:adv:1"]);
  assert.deepEqual(
    plan.queue.slice(0, siblingsInCet4.length).map((item) => item.key),
    siblingsInCet4,
  );
  storage.close();
});

await test("sidebar display preferences: JSON round-trip, persistence, and reset preservation", async () => {
  const memory = await makeStorage();
  const prefs = {
    dailyPlan: false,
    etymology: false,
    nextReview: true,
    howItWorks: false,
    deckSelector: false,
  };
  assert.deepEqual(
    normalizeSidebarCards(await memory.storage.getPreference(SIDEBAR_CARDS_KEY, DEFAULT_SIDEBAR_CARDS)),
    DEFAULT_SIDEBAR_CARDS,
  );
  await memory.storage.setPreference(SIDEBAR_CARDS_KEY, prefs);
  await memory.storage.setPreference("someOtherPreference", [1, 2, 3]);

  const reopened = await memory.reopen();
  assert.deepEqual(
    normalizeSidebarCards(await reopened.getPreference(SIDEBAR_CARDS_KEY, DEFAULT_SIDEBAR_CARDS)),
    prefs,
  );
  assert.deepEqual(await reopened.getPreference("missingPreference", { fallback: true }), { fallback: true });
  assert.deepEqual(await reopened.getPreference("someOtherPreference", null), [1, 2, 3]);

  await reopened.resetLearningData();
  assert.deepEqual(await reopened.getPreference(SIDEBAR_CARDS_KEY, null), prefs);
  assert.deepEqual(await reopened.getPreference("someOtherPreference", null), [1, 2, 3]);

  reopened.close();
  memory.storage.close();
});

await test("user persistence: IndexedDB, legacy localStorage migration, and fallback", async () => {
  const bytes = new Uint8Array([1, 2, 3, 250, 255, 0, 127]);
  const store = new Map();
  const localStorageImpl = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  localStorageImpl.setItem(LEGACY_STORAGE_KEY, bytesToBase64(bytes));
  const idb = new IDBFactory();

  const adapter = await openUserPersistence({ indexedDBImpl: idb, localStorageImpl });
  assert.equal(adapter.backend, "indexeddb");
  assert.deepEqual(await adapter.load(), bytes);
  assert.equal(adapter.didMigrate(), true);
  assert.equal(localStorageImpl.getItem(LEGACY_STORAGE_KEY), null);

  const updated = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2, 1]);
  await adapter.save(updated);
  const reopened = await openUserPersistence({ indexedDBImpl: idb, localStorageImpl });
  assert.deepEqual(await reopened.load(), updated);
  assert.equal(reopened.didMigrate(), false);

  const fallbackStore = new Map();
  const fallbackLocal = {
    getItem: (key) => (fallbackStore.has(key) ? fallbackStore.get(key) : null),
    setItem: (key, value) => fallbackStore.set(key, String(value)),
    removeItem: (key) => fallbackStore.delete(key),
  };
  const fallback = await openUserPersistence({ indexedDBImpl: null, localStorageImpl: fallbackLocal });
  assert.equal(fallback.backend, "localstorage");
  assert.equal(await fallback.load(), null);
  await fallback.save(bytes);
  assert.equal(fallbackLocal.getItem(LEGACY_STORAGE_KEY), bytesToBase64(bytes));
  assert.deepEqual(base64ToBytes(fallbackLocal.getItem(LEGACY_STORAGE_KEY)), bytes);
});

await test("legacy user database migrates away the retired experiment log column", async () => {
  const memory = await makeStorage();
  const now = fixedNow();
  const plan = await memory.storage.getTodayQueue(now, { newTarget: 20, reviewLimit: 120 });
  await memory.storage.saveReview({
    lexemeKey: plan.queue[0].key,
    rating: 3,
    now,
    elapsedMs: 500,
    queueType: "new",
  });
  const legacyDb = new SQL.Database(memory.getPersisted());
  legacyDb.run("ALTER TABLE review_log ADD COLUMN experiment_group TEXT");
  legacyDb.run("UPDATE review_log SET experiment_group = 'control'");
  legacyDb.run("UPDATE meta SET value = '1' WHERE key = 'schema_version'");
  const legacyBytes = legacyDb.export();
  legacyDb.close();

  const migrated = await makeStorage({ userBytes: legacyBytes });
  const checkDb = new SQL.Database(migrated.getPersisted());
  const columns = [];
  const info = checkDb.prepare("PRAGMA table_info(review_log)");
  while (info.step()) columns.push(info.getAsObject().name);
  info.free();
  const schemaVersion = checkDb.exec("SELECT value FROM meta WHERE key = 'schema_version'")[0].values[0][0];
  checkDb.close();
  assert.equal(columns.includes("experiment_group"), false);
  assert.equal(columns.includes("queue_type"), true);
  assert.equal(schemaVersion, "3");
  assert.equal(columns.includes("event_id"), true);
  assert.equal((await migrated.storage.getTodayLogs(now)).length, 1);
  assert.equal("experimentGroup" in (await migrated.storage.getTodayLogs(now))[0], false);
  await migrated.storage.saveReview({
    lexemeKey: plan.queue[1].key,
    rating: 3,
    now: now + 2000,
    elapsedMs: 600,
    queueType: "new",
  });
  const exported = await migrated.storage.exportData();
  assert.deepEqual(exported.data.reviewLogs.map((log) => log.id), [1, 2]);
  migrated.storage.close();
  memory.storage.close();
});

await test("cloud sync: outbox, deterministic review replay, and LWW settings/cache", async () => {
  const deviceA = await makeStorage();
  const deviceB = await makeStorage();
  const key = "consider:v:1";
  const base = fixedNow();
  const t1 = base;
  const t2 = t1 + 10 * 60000;
  const t3 = t2 + 10 * 60000;
  const t4 = t3 + 10 * 60000;
  const rowsFromBytes = (bytes, sql, params = []) => {
    const db = new SQL.Database(bytes);
    try {
      const statement = db.prepare(sql);
      try {
        if (params.length) statement.bind(params);
        const rows = [];
        while (statement.step()) rows.push(statement.getAsObject());
        return rows;
      } finally {
        statement.free();
      }
    } finally {
      db.close();
    }
  };

  await deviceA.storage.setSettings({
    dailyNewWords: 25,
    dailyReviewLimit: 140,
    dailyTaskLimit: 600,
    breakEvery: 30,
    examDate: "2027-01-15",
  });
  await deviceA.storage.setPreference("selectedDeck", "cet4");
  await deviceA.storage.setPreference("sidebarCards", { deckSelector: false, etymology: true });
  const localAiConfig = {
    apiKey: "not-a-real-key",
    baseUrl: "https://api.deepseek.com",
    model: "unit-model",
    enabled: true,
  };
  await deviceA.storage.setPreference(AI_SERVICE_CONFIG_KEY, localAiConfig);
  await deviceA.storage.saveReview({ lexemeKey: key, rating: 3, now: t1, elapsedMs: 120, queueType: "new" });
  await deviceA.storage.saveReview({ lexemeKey: key, rating: 4, now: t2, elapsedMs: 180, queueType: "review" });
  await deviceA.storage.saveMemoryHook(key, "测试记忆钩子", { model: "unit-model", now: t2 });
  await deviceA.storage.saveOriginExplanation(key, "测试词源解释", { model: "unit-model", now: t2 });

  const counts = await deviceA.storage.prepareFullSync({ includeSettings: true });
  assert.deepEqual(counts, { reviews: 2, settings: 7, aiCache: 2 });
  let eventsA = deviceA.storage.getPendingSyncEvents(500);
  assert.equal(eventsA.length, 11);
  assert.equal(eventsA.filter((event) => event.kind === "review").length, 2);
  assert.equal(eventsA.filter((event) => event.kind === "setting").length, 7);
  assert.equal(eventsA.filter((event) => event.kind === "ai_cache").length, 2);
  assert.equal(JSON.stringify(eventsA).includes("not-a-real-key"), false);
  assert.equal(eventsA.some((event) => event.data?.key === AI_SERVICE_CONFIG_KEY), false);

  const initialEvents = eventsA.map((event) => structuredClone(event));
  await deviceA.storage.acknowledgeSyncEvents(eventsA.map((event) => event.id));
  assert.equal(deviceA.storage.countPendingSyncEvents(), 0);

  await deviceB.storage.applyRemoteSyncEvents(initialEvents);
  assert.equal(deviceB.storage.countPendingSyncEvents(), 0);
  assert.deepEqual((await deviceB.storage.getCard(key)).card, (await deviceA.storage.getCard(key)).card);
  assert.deepEqual(await deviceB.storage.getSettings(), await deviceA.storage.getSettings());
  assert.equal(await deviceB.storage.getPreference("selectedDeck", null), "cet4");
  assert.deepEqual(await deviceB.storage.getPreference("sidebarCards", null), {
    deckSelector: false,
    etymology: true,
  });
  assert.equal(await deviceB.storage.getPreference(AI_SERVICE_CONFIG_KEY, "missing"), "missing");
  const cacheKeysB = rowsFromBytes(deviceB.getPersisted(), "SELECT key FROM ai_cache ORDER BY key").map(
    (row) => row.key,
  );
  assert.deepEqual(cacheKeysB, [`memory-hook:${key}`, `origin-explanation:${key}`].sort());

  deviceA.storage.setSyncActive(true);
  deviceB.storage.setSyncActive(true);
  await deviceA.storage.saveReview({ lexemeKey: key, rating: 2, now: t3, elapsedMs: 90, queueType: "review" });
  await deviceB.storage.saveReview({ lexemeKey: key, rating: 4, now: t4, elapsedMs: 75, queueType: "review" });
  eventsA = deviceA.storage.getPendingSyncEvents();
  const eventsB = deviceB.storage.getPendingSyncEvents();
  assert.equal(eventsA.length, 1);
  assert.equal(eventsB.length, 1);
  assert.equal(eventsA[0].kind, "review");
  assert.equal(eventsB[0].kind, "review");

  const crossA = await deviceA.storage.applyRemoteSyncEvents([structuredClone(eventsB[0])]);
  const crossB = await deviceB.storage.applyRemoteSyncEvents([structuredClone(eventsA[0])]);
  assert.equal(crossA.reviewEventsAdded, 1);
  assert.equal(crossB.reviewEventsAdded, 1);
  assert.equal(deviceA.storage.countPendingSyncEvents(), 1);
  assert.equal(deviceB.storage.countPendingSyncEvents(), 1);
  const cardA = await deviceA.storage.getCard(key);
  const cardB = await deviceB.storage.getCard(key);
  assert.deepEqual(cardB.card, cardA.card);

  let expected = await scheduler.newCard({ now: new Date(t1) });
  expected.cardId = key;
  for (const [ts, rating] of [
    [t1, 3],
    [t2, 4],
    [t3, 2],
    [t4, 4],
  ]) {
    expected = (await scheduler.review({ card: expected, grade: rating, now: new Date(ts) })).card;
  }
  assert.deepEqual(cardA.card, JSON.parse(JSON.stringify(expected)));
  assert.equal(cardA.updatedAt, t4);
  const logsA = rowsFromBytes(deviceA.getPersisted(), "SELECT * FROM review_log ORDER BY ts");
  const logsB = rowsFromBytes(deviceB.getPersisted(), "SELECT * FROM review_log ORDER BY ts");
  assert.deepEqual(logsA.map((row) => row.event_id), logsB.map((row) => row.event_id));
  assert.equal(logsA.every((row) => row.state_before && row.state_after), true);
  assert.equal(new Set(logsA.map((row) => row.event_id)).size, 4);
  const repeated = await deviceA.storage.applyRemoteSyncEvents([structuredClone(eventsB[0])]);
  assert.equal(repeated.reviewEventsAdded, 0);

  const future = Date.now() + 600000;
  const futureSetting = await deviceA.storage.applyRemoteSyncEvents([
    {
      id: "setting_future_1",
      kind: "setting",
      clientTs: future,
      data: { key: "selectedDeck", value: JSON.stringify("ielts"), updatedAt: future },
    },
  ]);
  assert.equal(futureSetting.settingsUpdated, 1);
  assert.equal(await deviceA.storage.getPreference("selectedDeck", null), "ielts");
  const staleSetting = await deviceA.storage.applyRemoteSyncEvents([
    {
      id: "setting_stale_1",
      kind: "setting",
      clientTs: future - 1000,
      data: { key: "selectedDeck", value: JSON.stringify("kaoyan"), updatedAt: future - 1000 },
    },
  ]);
  assert.equal(staleSetting.settingsUpdated, 0);
  assert.equal(await deviceA.storage.getPreference("selectedDeck", null), "ielts");

  const futureCache = await deviceA.storage.applyRemoteSyncEvents([
    {
      id: "cache_future_1",
      kind: "ai_cache",
      clientTs: future,
      data: {
        key: `origin-explanation:${key}`,
        value: JSON.stringify({ explanation: "云端较新的缓存", model: "test", generated_at: "future" }),
        ts: future,
      },
    },
  ]);
  assert.equal(futureCache.aiCacheUpdated, 1);
  const staleCache = await deviceA.storage.applyRemoteSyncEvents([
    {
      id: "cache_stale_1",
      kind: "ai_cache",
      clientTs: future - 1000,
      data: {
        key: `origin-explanation:${key}`,
        value: JSON.stringify({ explanation: "过期的旧缓存", model: "test", generated_at: "old" }),
        ts: future - 1000,
      },
    },
  ]);
  assert.equal(staleCache.aiCacheUpdated, 0);
  const cacheRow = rowsFromBytes(deviceA.getPersisted(), "SELECT value, ts FROM ai_cache WHERE key = ?", [
    `origin-explanation:${key}`,
  ])[0];
  assert.equal(JSON.parse(cacheRow.value).explanation, "云端较新的缓存");
  assert.equal(cacheRow.ts, future);

  const blocked = await deviceA.storage.applyRemoteSyncEvents([
    {
      id: "setting_ai_1",
      kind: "setting",
      clientTs: future + 1000,
      data: {
        key: AI_SERVICE_CONFIG_KEY,
        value: JSON.stringify({ apiKey: "must-not-arrive" }),
        updatedAt: future + 1000,
      },
    },
    {
      id: "setting_sync_1",
      kind: "setting",
      clientTs: future + 1000,
      data: { key: "syncCode", value: "WQ-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA", updatedAt: future + 1000 },
    },
  ]);
  assert.equal(blocked.settingsUpdated, 0);
  assert.deepEqual(await deviceA.storage.getPreference(AI_SERVICE_CONFIG_KEY, null), localAiConfig);
  assert.equal(await deviceA.storage.getPreference("syncCode", null), null);
  assert.equal(deviceA.storage.countPendingSyncEvents(), 1);
  assert.equal(deviceB.storage.countPendingSyncEvents(), 1);

  deviceA.storage.close();
  deviceB.storage.close();
});

await test("600 tasks/day: 600 new cards, total task cap, and next-day due priority", async () => {
  const memory = await makeStorage();
  const now = fixedNow();
  const plan1 = await memory.storage.getTodayQueue(now, { newTarget: 600, reviewLimit: 600, taskLimit: 600 });
  assert.equal(plan1.queue.length, 600);
  assert.equal(plan1.newQueued, 600);
  assert.equal(plan1.dueQueued, 0);
  assert.equal(plan1.taskLimit, 600);
  assert.equal(plan1.completedToday, 0);
  assert.equal(new Set(plan1.queue.map((item) => item.key)).size, 600);
  assert.equal(plan1.totalLexemes, 12085);

  for (let index = 0; index < 600; index += 1) {
    const item = plan1.queue[index];
    await memory.storage.saveReview({
      lexemeKey: item.key,
      rating: 3,
      now: now + index * 100,
      elapsedMs: 500,
      queueType: "new",
    });
  }
  const after = now + 600 * 100 + 1000;
  const plan2 = await memory.storage.getTodayQueue(after, { newTarget: 600, reviewLimit: 600, taskLimit: 600 });
  assert.equal(plan2.completedToday, 600);
  assert.equal(plan2.taskLimitReached, true);
  assert.equal(plan2.queue.length, 0);
  assert.equal(plan2.newQueued, 0);
  assert.equal(plan2.introducedToday, 600);
  assert.equal(plan2.totalCards, 600);
  assert.equal((await memory.storage.getTodayLogs(after)).length, 600);

  const day2 = new Date(2026, 11, 28, 12, 0, 0).getTime();
  const plan3 = await memory.storage.getTodayQueue(day2, { newTarget: 600, reviewLimit: 600, taskLimit: 600 });
  assert.equal(plan3.dueTotal, 600);
  assert.equal(plan3.dueQueued, 600);
  assert.equal(plan3.queue.length, 600);
  assert.equal(plan3.newQueued, 0);
  assert.equal(plan3.newTarget, 600);
  assert.equal(plan3.newAllowance, 0);
  assert.ok(plan3.queue.every((item) => item.type === "review"));
  memory.storage.close();
});

await test("backup: versioned payload, checksum, round-trip, tamper and reset", async () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] }), '{"a":[2,{"c":3,"d":4}],"b":1}');
  const now = fixedNow();
  const source = await makeStorage();
  const plan = await source.storage.getTodayQueue(now, { newTarget: 20, reviewLimit: 120 });
  for (let index = 0; index < 4; index += 1) {
    await source.storage.saveReview({
      lexemeKey: plan.queue[index].key,
      rating: [1, 2, 3, 4][index],
      now: now + index * 3000,
      elapsedMs: 1000 + index,
      queueType: "new",
    });
  }
  const settings = await source.storage.setSettings({ dailyNewWords: 25, dailyReviewLimit: 80, examDate: "2027-01-15" });
  assert.deepEqual(settings, {
    dailyNewWords: 25,
    dailyReviewLimit: 80,
    dailyTaskLimit: 600,
    breakEvery: 0,
    examDate: "2027-01-15",
  });
  const sidebarPrefs = { dailyPlan: false, nextReview: true, howItWorks: false };
  await source.storage.setPreference(SIDEBAR_CARDS_KEY, sidebarPrefs);
  const sourceAiConfig = normalizeAiConfig({
    apiKey: "sk-source-secret",
    baseUrl: "https://api.source.example/v1",
    model: "source-model",
    enabled: true,
  });
  await source.storage.setPreference(AI_SERVICE_CONFIG_KEY, sourceAiConfig);
  await source.storage.saveMemoryHook("appear:v:1", "备份中的 AI 记忆钩子。");
  await source.storage.saveOriginExplanation("appear:v:1", "备份中的 AI 词源流变说明。");
  const payload = await source.storage.exportData();
  assert.equal(payload.format, "word-origin-backup");
  assert.equal(payload.version, 1);
  assert.match(payload.checksum, /^sha256:[0-9a-f]{64}$/);
  assert.equal(payload.appVersion, APP_VERSION);
  assert.equal(payload.dictionary.lexemeCount, 12085);
  assert.equal(payload.data.cards.length, 4);
  assert.equal(payload.data.reviewLogs.length, 4);
  assert.equal(payload.data.settings.length, 6); // 5 plan settings + one stored visibility-preferences record
  assert.equal(payload.data.settings.some((row) => row.key === AI_SERVICE_CONFIG_KEY), false);
  assert.equal(payload.data.aiCache.length, 2);
  assert.equal(await verifyBackupPayload(payload), true);

  // Serialise as a real file would be.
  const serialized = JSON.stringify(payload, null, 2);
  assert.equal(serialized.includes("sk-source-secret"), false);
  const target = await makeStorage();
  const targetAiConfig = normalizeAiConfig({
    apiKey: "sk-target-secret",
    baseUrl: "https://api.target.example",
    model: "target-model",
    enabled: false,
  });
  await target.storage.setPreference(AI_SERVICE_CONFIG_KEY, targetAiConfig);
  const summary = await target.storage.importData(serialized);
  assert.deepEqual(
    { cards: summary.cards, reviewLogs: summary.reviewLogs, settings: summary.settings },
    { cards: 4, reviewLogs: 4, settings: 6 },
  );
  assert.equal(summary.version, 1);
  const restored = await target.storage.exportData();
  assert.deepEqual(restored.data.cards, payload.data.cards);
  assert.deepEqual(restored.data.reviewLogs, payload.data.reviewLogs);
  assert.deepEqual(restored.data.settings, payload.data.settings);
  assert.deepEqual(await target.storage.getSettings(), settings);
  assert.deepEqual(await target.storage.getPreference(SIDEBAR_CARDS_KEY, null), sidebarPrefs);
  assert.deepEqual(await target.storage.getPreference(AI_SERVICE_CONFIG_KEY, null), targetAiConfig);
  assert.equal((await target.storage.getLexeme("appear:v:1")).memoryHook, "备份中的 AI 记忆钩子。");
  assert.equal(
    (await target.storage.getLexeme("appear:v:1")).originExplanation,
    "备份中的 AI 词源流变说明。",
  );
  assert.equal(restored.dbCreatedAt, payload.dbCreatedAt);

  // A v0.2 backup still carries experiment_group on review logs.  It must remain
  // importable while the retired field never enters the migrated user schema.
  const legacyTarget = await makeStorage();
  const legacyLogs = payload.data.reviewLogs.map((log, index) => ({
    ...log,
    experiment_group: index % 2 === 0 ? "control" : "etymology",
  }));
  const legacyPayload = await buildBackupPayload({
    data: { ...payload.data, reviewLogs: legacyLogs },
    dictionary: payload.dictionary,
    createdAt: payload.createdAt,
    dbCreatedAt: payload.dbCreatedAt,
    appVersion: "0.2.0",
  });
  const legacySummary = await legacyTarget.storage.importData(legacyPayload);
  assert.equal(legacySummary.reviewLogs, 4);
  assert.equal((await legacyTarget.storage.getTodayLogs(now)).length, 4);
  assert.equal("experimentGroup" in (await legacyTarget.storage.getTodayLogs(now))[0], false);
  const legacyExport = await legacyTarget.storage.exportData();
  assert.equal(legacyExport.data.reviewLogs.some((log) => "experiment_group" in log), false);
  legacyTarget.storage.close();

  // Tampered content must fail checksum before anything is replaced.
  const tampered = JSON.parse(serialized);
  tampered.data.settings.find((row) => row.key === "dailyNewWords").value = "999";
  const beforeTamper = await target.storage.exportData();
  await assert.rejects(target.storage.importData(tampered), (error) => {
    assert.ok(error instanceof BackupError);
    assert.equal(error.code, "CHECKSUM_MISMATCH");
    return true;
  });
  assert.deepEqual((await target.storage.exportData()).data, beforeTamper.data);

  // Versioning / envelope errors
  const newer = JSON.parse(serialized);
  newer.version = 99;
  await assert.rejects(verifyBackupPayload(newer), (error) => error.code === "UNSUPPORTED_VERSION");
  const older = JSON.parse(serialized);
  older.version = 0;
  await assert.rejects(verifyBackupPayload(older), (error) => error.code === "UNSUPPORTED_VERSION");
  const missingChecksum = JSON.parse(serialized);
  delete missingChecksum.checksum;
  await assert.rejects(verifyBackupPayload(missingChecksum), (error) => error.code === "MISSING_CHECKSUM");
  const wrongFormat = JSON.parse(serialized);
  wrongFormat.format = "something-else";
  await assert.rejects(verifyBackupPayload(wrongFormat), (error) => error.code === "INVALID_FORMAT");
  await assert.rejects(target.storage.importData("{ not json"), (error) => error.code === "INVALID_JSON");

  // Shape validation runs only after checksum verification.  A checksum-valid
  // payload with missing arrays must still be rejected.
  const malformedBase = {
    format: "word-origin-backup",
    version: 1,
    createdAt: new Date().toISOString(),
    dbCreatedAt: payload.dbCreatedAt,
    appVersion: APP_VERSION,
    dictionary: payload.dictionary,
    data: { cards: [], reviewLogs: [], settings: [] }, // userLexemes & aiCache missing
  };
  const malformed = { ...malformedBase, checksum: `sha256:${await (await import("../app/backup.js")).sha256Hex(canonicalJson(malformedBase))}` };
  await assert.rejects(target.storage.importData(malformed), (error) => error.code === "INVALID_SHAPE");

  // Reset clears learning data but preserves plan settings and display preferences.
  const persistBeforeReset = target.getPersistCalls();
  await target.storage.resetLearningData();
  assert.ok(target.getPersistCalls() > persistBeforeReset);
  assert.equal((await target.storage.getCards()).length, 0);
  assert.deepEqual(await target.storage.getSettings(), settings);
  assert.deepEqual(await target.storage.getPreference(SIDEBAR_CARDS_KEY, null), sidebarPrefs);
  assert.deepEqual(await target.storage.getPreference(AI_SERVICE_CONFIG_KEY, null), targetAiConfig);
  assert.equal((await target.storage.getLexeme("appear:v:1")).memoryHook, "备份中的 AI 记忆钩子。");
  assert.equal(
    (await target.storage.getLexeme("appear:v:1")).originExplanation,
    "备份中的 AI 词源流变说明。",
  );
  const resetExport = await target.storage.exportData();
  assert.equal(resetExport.data.cards.length, 0);
  assert.equal(resetExport.data.reviewLogs.length, 0);
  assert.equal(resetExport.data.settings.length, 6);

  source.storage.close();
  target.storage.close();
});

await test("buildBackupPayload verifies and detects reordered keys consistently", async () => {
  const createdAt = "2026-12-27T04:00:00.000Z";
  const first = await buildBackupPayload({
    data: { cards: [], reviewLogs: [], userLexemes: [], aiCache: [], settings: [] },
    dictionary: { lexemeCount: 100, dataVersion: "test" },
    createdAt,
    dbCreatedAt: createdAt,
  });
  const second = await buildBackupPayload({
    dictionary: { dataVersion: "test", lexemeCount: 100 },
    dbCreatedAt: createdAt,
    createdAt,
    data: { settings: [], aiCache: [], userLexemes: [], reviewLogs: [], cards: [] },
  });
  assert.equal(first.checksum, second.checksum);
  assert.equal(await verifyBackupPayload(second), true);
});

await test("cloud API client: sync code format, auth headers, and server error mapping", async () => {
  const code = "WQ-ABCD-EFGH-JKLM-NPQR-STUV-WXYZ";
  assert.equal(normalizeSyncCode(" wq abcd-efgh jklm npqr stuv wxyz "), code);
  assert.equal(normalizeSyncCode("WQ-ABCD-EFGH-JKLM-NPQR-STUV-WXYI"), "");
  assert.equal(normalizeSyncCode("WQ-0000-0000-0000-0000-0000-0000"), "");
  assert.equal(normalizeSyncCode("not-a-code"), "");

  const mockJson = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
  const apiBase = "https://cloud.example";

  let call = null;
  const pulled = await pullSyncEvents(apiBase, code, 12, 50, async (url, init) => {
    call = { url, init };
    return mockJson(200, { events: [], cursor: 12, hasMore: false });
  });
  assert.deepEqual(pulled, { events: [], cursor: 12, hasMore: false });
  assert.equal(call.url, `${apiBase}/api/sync/events?after=12&limit=50`);
  assert.equal(call.init.method, "GET");
  assert.equal(call.init.headers.Authorization, `Bearer ${code}`);

  const outgoing = [
    {
      id: "evt_1234567890abcdef",
      kind: "review",
      clientTs: 1000,
      data: { rating: 3 },
    },
  ];
  const pushed = await pushSyncEvents(apiBase, code, outgoing, async (url, init) => {
    call = { url, init };
    return mockJson(200, { accepted: 1, duplicates: 0 });
  });
  assert.equal(pushed.accepted, 1);
  assert.equal(call.url, `${apiBase}/api/sync/events`);
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.headers.Authorization, `Bearer ${code}`);
  assert.deepEqual(JSON.parse(call.init.body), { events: outgoing });

  const created = await createSyncSpace(apiBase, async (url, init) => {
    call = { url, init };
    return mockJson(201, { code });
  });
  assert.equal(created.code, code);
  assert.equal(call.url, `${apiBase}/api/sync/spaces`);
  assert.equal(call.init.headers.Authorization, undefined);

  await assert.rejects(
    () =>
      cloudRequest("/api/sync/events", {
        apiBase,
        code,
        fetchImpl: async () => mockJson(401, { error: { code: "UNAUTHORIZED", message: "同步码无效。" } }),
      }),
    (error) =>
      error instanceof CloudSyncError &&
      error.status === 401 &&
      error.code === "UNAUTHORIZED" &&
      error.message === "同步码无效。",
  );
  await assert.rejects(
    () =>
      cloudRequest("/api/sync/events", {
        apiBase,
        code,
        fetchImpl: async () => {
          throw new TypeError("offline");
        },
      }),
    (error) => error instanceof CloudSyncError && error.code === "CLOUD_UNREACHABLE",
  );
  await assert.rejects(
    () => cloudRequest("/api/health", { apiBase: "", fetchImpl: async () => mockJson(200, {}) }),
    (error) => error instanceof CloudSyncError && error.code === "CLOUD_NOT_CONFIGURED",
  );
});

await test("AI service: endpoint resolution, payload sanitization, and user-facing errors", async () => {
  assert.equal(resolveChatEndpoint("https://api.deepseek.com"), "https://api.deepseek.com/chat/completions");
  assert.equal(resolveChatEndpoint("https://api.example.com/v1/"), "https://api.example.com/v1/chat/completions");
  assert.equal(
    resolveChatEndpoint("https://api.example.com/v1/chat/completions"),
    "https://api.example.com/v1/chat/completions",
  );
  assert.throws(() => resolveChatEndpoint("file:///tmp/key"), AiServiceError);
  assert.throws(() => resolveChatEndpoint("https://api.example.com/v1?target=other"), AiServiceError);

  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, init };
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "```json\n{\"memory_hook\":\"re- 是“再一次”，review 就是再看一遍、复习。\"}\n```" } }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const config = {
    apiKey: "sk-unit-test-secret",
    baseUrl: "https://api.example.com/v1/",
    model: "test-model",
    enabled: true,
  };
  const result = await generateMemoryHook({
    config,
    word: "review",
    pos: "v",
    definitionCn: "复习",
    phonetic: "/rɪˈvjuː/",
    fetchImpl,
  });
  assert.deepEqual(result, { memory_hook: "re- 是“再一次”，review 就是再看一遍、复习。", model: "test-model" });
  assert.equal(captured.url, "https://api.example.com/v1/chat/completions");
  assert.equal(captured.init.headers.Authorization, "Bearer sk-unit-test-secret");
  const requestBody = JSON.parse(captured.init.body);
  assert.equal(requestBody.model, "test-model");
  assert.match(requestBody.messages[0].content, /记忆钩子/);
  assert.match(requestBody.messages[1].content, /review/);
  assert.equal(JSON.stringify(result).includes("sk-unit-test-secret"), false);

  const tokenBudgets = [];
  const adaptiveResult = await generateMemoryHook({
    config,
    word: "review",
    pos: "v",
    definitionCn: "复习",
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      tokenBudgets.push(body.max_tokens);
      if (tokenBudgets.length === 1) {
        return new Response(
          JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "" } }] }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: "{\"memory_hook\":\"再看一遍，就是复习。\"}" } }],
        }),
        { status: 200 },
      );
    },
  });
  assert.deepEqual(tokenBudgets, [1200, 2400]);
  assert.equal(adaptiveResult.memory_hook, "再看一遍，就是复习。");
  await assert.rejects(
    generateMemoryHook({
      config: { ...config, enabled: false },
      word: "review",
      pos: "v",
      definitionCn: "复习",
      fetchImpl,
    }),
    (error) => error instanceof AiServiceError && error.code === "AI_DISABLED" && error.status === 403,
  );

  await assert.rejects(
    generateMemoryHook({
      config,
      word: "review",
      pos: "v",
      definitionCn: "复习",
      fetchImpl: async () => new Response("invalid key", { status: 401 }),
    }),
    (error) =>
      error instanceof AiServiceError &&
      error.status === 401 &&
      /API Key 无效/.test(error.message) &&
      !error.message.includes("sk-unit-test-secret"),
  );
  await assert.rejects(
    generateMemoryHook({
      config,
      word: "review",
      pos: "v",
      definitionCn: "复习",
      fetchImpl: async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: "{\"memory_hook\":\"  \"}" } }] }), {
          status: 200,
        }),
    }),
    (error) => error instanceof AiServiceError && error.code === "EMPTY_RESULT",
  );

  const chain = [
    { relType: "inherited", lang: "中古英语", form: "consideren", gloss: "考虑" },
    { relType: "derived", lang: "中古法语", form: "considerer", gloss: "" },
    { relType: "derived", lang: "拉丁语", form: "considerare", gloss: "一起观察" },
  ];
  const originMessages = buildOriginExplanationMessages({
    word: "consider",
    pos: "v",
    definitionCn: "考虑",
    phonetic: "/kənˈsɪdə/",
    chain,
  });
  assert.match(originMessages[0].content, /历史词源教学助手/);
  assert.match(originMessages[1].content, /consider → 继承自｜中古英语｜consideren｜考虑/);
  let originCaptured;
  const originResult = await generateOriginExplanation({
    config,
    word: "consider",
    pos: "v",
    definitionCn: "考虑",
    phonetic: "/kənˈsɪdə/",
    chain,
    fetchImpl: async (url, init) => {
      originCaptured = { url, init };
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "{\"explanation\":\"根据现有词源链，consider 经中古法语 considerer 来自拉丁语 considerare，原义与“一起观察、细看”有关，后来发展出“考虑、认为”的含义。\"}",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });
  assert.equal(originResult.model, "test-model");
  assert.match(originResult.explanation, /根据现有词源链/);
  assert.equal(originCaptured.url, "https://api.example.com/v1/chat/completions");
  assert.equal(originCaptured.init.headers.Authorization, "Bearer sk-unit-test-secret");
  const originRequest = JSON.parse(originCaptured.init.body);
  assert.match(originRequest.messages[0].content, /只能使用用户提供的词形/);
  assert.match(originRequest.messages[1].content, /拉丁语｜considerare/);
  assert.equal(JSON.stringify(originResult).includes("sk-unit-test-secret"), false);
});

await test("browser AI core: direct CORS-ready requests and static PWA wiring", async () => {
  const corePath = path.join(ROOT, "app", "ai-core.js");
  const coreSource = fs.readFileSync(corePath, "utf8");
  assert.ok(fs.existsSync(corePath));
  assert.doesNotMatch(coreSource, /\bBuffer\b|\bprocess\.|\bnode:[\w-]+/);
  assert.doesNotMatch(coreSource, /User-Agent/);

  const config = {
    apiKey: "sk-browser-unit-test",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    enabled: true,
  };
  let captured;
  const directResult = await generateMemoryHook({
    config,
    word: "of",
    pos: "prep",
    definitionCn: "的，属于",
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "{\"memory_hook\":\"of 表示所属或来源。\"}" } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });
  assert.equal(captured.url, "https://api.deepseek.com/chat/completions");
  assert.equal(captured.init.method, "POST");
  assert.equal(captured.init.headers.Authorization, "Bearer sk-browser-unit-test");
  assert.equal("User-Agent" in captured.init.headers, false);
  assert.equal(directResult.memory_hook, "of 表示所属或来源。");

  await assert.rejects(
    generateMemoryHook({
      config,
      word: "of",
      pos: "prep",
      definitionCn: "的，属于",
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
    }),
    (error) =>
      error instanceof AiServiceError &&
      error.status === 502 &&
      error.code === "UPSTREAM_UNREACHABLE",
  );

  const appSource = fs.readFileSync(path.join(ROOT, "app", "app.js"), "utf8");
  assert.match(appSource, /from "\.\/ai-core\.js"/);
  assert.match(appSource, /AI_SERVICE_INTRO_DIRECT/);
  assert.match(appSource, /generateMemoryHook\(\{ config, \.\.\.request \}\)/);
  assert.match(appSource, /generateOriginExplanation\(\{ config, \.\.\.request \}\)/);
  assert.doesNotMatch(appSource, /在线网页版需要先加入同步空间/);
});

await test("local AI HTTP route forwards only the minimal word request and never echoes the key", async () => {
  let upstreamAuth = "";
  let upstreamBody = null;
  const upstream = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    upstreamAuth = request.headers.authorization || "";
    upstreamBody = JSON.parse(body);
    const originMode = String(upstreamBody?.messages?.[0]?.content || "").includes(
      "历史词源教学助手",
    );
    response.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
    response.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: originMode
                ? "{\"explanation\":\"根据词源链，consider 经中古法语 considerer 来自拉丁语 considerare，后来发展出考虑、认为的含义。\"}"
                : "{\"memory_hook\":\"con- 想成“一起”，把各方面放一起考虑。\"}",
            },
          },
        ],
      }),
    );
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;
  const appServer = await startServer({ port: 0, host: "127.0.0.1" });
  try {
    const response = await fetch(`${appServer.url}/api/ai/memory-hook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        config: {
          apiKey: "sk-route-secret",
          baseUrl: `http://127.0.0.1:${upstreamPort}`,
          model: "test-model",
          enabled: true,
        },
        word: "consider",
        pos: "v",
        definitionCn: "考虑",
        phonetic: "/kənˈsɪdə/",
      }),
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.memory_hook, "con- 想成“一起”，把各方面放一起考虑。");
    assert.equal(result.model, "test-model");
    assert.equal(JSON.stringify(result).includes("sk-route-secret"), false);
    assert.equal(upstreamAuth, "Bearer sk-route-secret");
    assert.equal(upstreamBody.model, "test-model");
    assert.match(upstreamBody.messages[1].content, /consider/);
    assert.equal("apiKey" in upstreamBody, false);

    const originResponse = await fetch(`${appServer.url}/api/ai/origin-explanation`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        config: {
          apiKey: "sk-route-secret",
          baseUrl: `http://127.0.0.1:${upstreamPort}`,
          model: "test-model",
          enabled: true,
        },
        word: "consider",
        pos: "v",
        definitionCn: "考虑",
        phonetic: "/kənˈsɪdə/",
        chain: [
          { relType: "inherited", lang: "中古英语", form: "consideren", gloss: "考虑" },
          { relType: "derived", lang: "拉丁语", form: "considerare", gloss: "一起观察" },
        ],
      }),
    });
    assert.equal(originResponse.status, 200);
    const originResult = await originResponse.json();
    assert.match(originResult.explanation, /consider/);
    assert.equal(originResult.model, "test-model");
    assert.equal(JSON.stringify(originResult).includes("sk-route-secret"), false);
    assert.match(upstreamBody.messages[1].content, /中古英语｜consideren/);

    const disabledResponse = await fetch(`${appServer.url}/api/ai/origin-explanation`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        config: {
          apiKey: "sk-route-secret",
          baseUrl: `http://127.0.0.1:${upstreamPort}`,
          model: "test-model",
          enabled: false,
        },
        word: "consider",
        pos: "v",
        definitionCn: "考虑",
        chain: [{ relType: "inherited", lang: "中古英语", form: "consideren" }],
      }),
    });
    assert.equal(disabledResponse.status, 403);
    assert.equal((await disabledResponse.json()).error.code, "AI_DISABLED");

    const wrongMethod = await fetch(`${appServer.url}/api/ai/memory-hook`);
    assert.equal(wrongMethod.status, 405);
    assert.equal((await wrongMethod.json()).error.code, "METHOD_NOT_ALLOWED");

    const invalidUrl = await fetch(`${appServer.url}/api/ai/memory-hook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        config: {
          apiKey: "sk-route-secret",
          baseUrl: "file:///tmp/key",
          model: "test-model",
          enabled: true,
        },
        word: "consider",
        pos: "v",
        definitionCn: "考虑",
      }),
    });
    assert.equal(invalidUrl.status, 400);
    const invalidPayload = await invalidUrl.json();
    assert.equal(invalidPayload.error.code, "INVALID_BASE_URL");
    assert.equal(JSON.stringify(invalidPayload).includes("sk-route-secret"), false);
  } finally {
    await appServer.close();
    await new Promise((resolve) => {
      upstream.close(resolve);
      upstream.closeAllConnections?.();
    });
  }
});

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} unit test groups passed`);
if (failed.length) {
  process.exitCode = 1;
}
