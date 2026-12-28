// Storage abstraction: the only module that knows SQLite table layouts.
// The UI talks to these async methods, so a Tauri/native-SQLite implementation
// can replace SqlJsStorage later without touching the study flow.

import { BackupError, buildBackupPayload, prepareBackupImport } from "./backup.js";
import {
  AI_SERVICE_CONFIG_KEY,
  APP_VERSION,
  DECKS,
  DEFAULT_SETTINGS,
  PARAM_VERSION,
  TASK_TYPE,
  localDayBounds,
  normalizeSettings,
} from "./domain.js";

export const USER_SCHEMA_VERSION = 3;
export const MEMORY_HOOK_CACHE_PREFIX = "memory-hook:";
export const ORIGIN_EXPLANATION_CACHE_PREFIX = "origin-explanation:";

const USER_SCHEMA = `
CREATE TABLE IF NOT EXISTS card (
  lexeme_key       TEXT PRIMARY KEY,
  task_type        TEXT NOT NULL DEFAULT 'recognition',
  fsrs_state       TEXT NOT NULL,
  first_learned_at INTEGER,
  last_rating      INTEGER,
  param_version    TEXT,
  updated_at       INTEGER
);
CREATE TABLE IF NOT EXISTS review_log (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  lexeme_key      TEXT NOT NULL,
  ts              INTEGER NOT NULL,
  rating          INTEGER NOT NULL,
  state_before    TEXT NOT NULL,
  state_after     TEXT NOT NULL,
  param_version   TEXT NOT NULL,
  elapsed_ms      INTEGER,
  queue_type      TEXT,
  event_id        TEXT
);
CREATE TABLE IF NOT EXISTS user_lexeme (
  key           TEXT PRIMARY KEY,
  definition    TEXT,
  enriched_json TEXT,
  source        TEXT
);
CREATE TABLE IF NOT EXISTS ai_cache (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  ts    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_outbox (
  event_id   TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  data_json  TEXT NOT NULL,
  client_ts  INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_log_ts ON review_log(ts);
CREATE INDEX IF NOT EXISTS idx_review_log_lexeme ON review_log(lexeme_key, ts);
`;

function asRows(db, sql, params = []) {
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

function asOne(db, sql, params = []) {
  const rows = asRows(db, sql, params);
  return rows.length ? rows[0] : null;
}

function placeholders(count) {
  return Array.from({ length: count }, () => "?").join(",");
}

function newSyncEventId() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return `evt_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function normalizeRemoteSyncEvent(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = String(raw.id ?? "");
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(id)) return null;
  const kind = String(raw.kind ?? "");
  const data = raw.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (kind === "review") {
    const lexemeKey = typeof data.lexemeKey === "string" ? data.lexemeKey : "";
    const ts = Number(data.ts);
    const rating = Number(data.rating);
    const elapsedMs = Number(data.elapsedMs);
    const queueType = typeof data.queueType === "string" ? data.queueType : "";
    const paramVersion = typeof data.paramVersion === "string" ? data.paramVersion : "";
    if (
      !lexemeKey ||
      lexemeKey.length > 120 ||
      !Number.isInteger(ts) ||
      ts <= 0 ||
      ![1, 2, 3, 4].includes(rating) ||
      !Number.isInteger(elapsedMs) ||
      elapsedMs < 0 ||
      elapsedMs > 86400000 ||
      !queueType ||
      queueType.length > 30 ||
      !paramVersion ||
      paramVersion.length > 100
    ) {
      return null;
    }
    return {
      id,
      kind,
      clientTs: Number(raw.clientTs) || ts,
      data: { lexemeKey, ts, rating, elapsedMs, queueType, paramVersion },
    };
  }
  if (kind === "setting") {
    const key = typeof data.key === "string" ? data.key : "";
    const value = typeof data.value === "string" ? data.value : "";
    const updatedAt = Number(data.updatedAt);
    if (
      !key ||
      key.length > 80 ||
      key === AI_SERVICE_CONFIG_KEY ||
      /^(?:api.?key|sync)/i.test(key) ||
      value.length > 10000 ||
      !Number.isInteger(updatedAt) ||
      updatedAt < 0
    ) {
      return null;
    }
    return { id, kind, clientTs: Number(raw.clientTs) || updatedAt, data: { key, value, updatedAt } };
  }
  if (kind === "ai_cache") {
    const key = typeof data.key === "string" ? data.key : "";
    const value = typeof data.value === "string" ? data.value : "";
    const ts = Number(data.ts);
    if (
      !(key.startsWith(MEMORY_HOOK_CACHE_PREFIX) || key.startsWith(ORIGIN_EXPLANATION_CACHE_PREFIX)) ||
      key.length > 200 ||
      value.length > 8000 ||
      !Number.isInteger(ts) ||
      ts < 0
    ) {
      return null;
    }
    return { id, kind, clientTs: Number(raw.clientTs) || ts, data: { key, value, ts } };
  }
  return null;
}

function parseJson(text, fallback = null) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function normalizeRoot(part) {
  return String(part || "").trim().replace(/^-+|-+$/g, "").toLowerCase();
}

// ts-fsrs 6.x schedules with real Date objects, while the plan's card table
// stores the full card state in SQLite JSON (ISO strings).  Revive dates on a
// copy before calling the scheduler, and never hand a mutable Date object to
// storage callers: the returned card mirrors exactly what was persisted.
function reviveFsrsCard(card) {
  const revived = { ...card };
  for (const key of ["dueAt", "lastReviewAt"]) {
    if (typeof revived[key] === "string") revived[key] = new Date(revived[key]);
  }
  return revived;
}

export class SqlJsStorage {
  constructor({ SQL, dictBytes, userBytes = null, scheduler, persistUser = async () => {} }) {
    if (!SQL) throw new Error("SqlJsStorage requires the sql.js SQL module");
    if (!dictBytes) throw new Error("SqlJsStorage requires dict.sqlite bytes");
    if (!scheduler) throw new Error("SqlJsStorage requires an FSRS scheduler");
    this.SQL = SQL;
    this.dictDb = new SQL.Database(dictBytes);
    this._userDbExisted = Boolean(userBytes && userBytes.length);
    this.userDb = new SQL.Database(userBytes && userBytes.length ? userBytes : undefined);
    this.scheduler = scheduler;
    this.persistUser = persistUser;
    this._dictionaryInfo = null;
    this._wordlists = null;
    this._legacyDeckTags = false;
    this._deckKeyCache = new Map();
    this._deckCountCache = new Map();
    this._mutationQueue = Promise.resolve();
    this._syncActive = false;
    this._assertDictionary();
    this._bootScopes = null;
    this._bootLexemeKeys = null;
    this._fullDictionaryPromise = null;
    // A brand-new user gets a tiny, fully usable bootstrap dictionary first.
    // The complete dictionary is installed in the background by the caller via
    // promoteToFullDictionary().
    if (asOne(this.dictDb, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'boot_scope'")) {
      this._bootScopes = new Map();
      this._bootLexemeKeys = new Set();
      for (const row of asRows(this.dictDb, "SELECT scope, lexeme_key FROM boot_scope")) {
        if (!this._bootScopes.has(row.scope)) this._bootScopes.set(row.scope, new Set());
        this._bootScopes.get(row.scope).add(row.lexeme_key);
        this._bootLexemeKeys.add(row.lexeme_key);
      }
    }
  }

  static async create(options) {
    const storage = new SqlJsStorage(options);
    await storage._initializeUserDatabase();
    return storage;
  }

  _assertDictionary(db = this.dictDb) {
    const table = asOne(db, "SELECT name FROM sqlite_master WHERE type='table' AND name='lexeme'");
    if (!table) throw new Error("dict.sqlite 缺少 lexeme 表");
    db.run("PRAGMA query_only = ON");
  }

  /**
   * Replace the bootstrap dictionary with the complete one.  The old database
   * is closed only after the new one passed validation; user data lives in a
   * separate database and is untouched.
   */
  promoteToFullDictionary(bytesPromise) {
    if (!this._bootScopes) return Promise.resolve();
    if (!this._fullDictionaryPromise) {
      this._fullDictionaryPromise = Promise.resolve(bytesPromise).then((bytes) => {
        if (!bytes || !bytes.length) throw new Error("完整词库为空");
        const next = new this.SQL.Database(bytes);
        try {
          this._assertDictionary(next);
        } catch (error) {
          try {
            next.close();
          } catch {
            // Keep the original validation error.
          }
          throw error;
        }
        const previous = this.dictDb;
        this.dictDb = next;
        this._bootScopes = null;
        this._bootLexemeKeys = null;
        this._dictionaryInfo = null;
        this._wordlists = null;
        this._legacyDeckTags = false;
        this._deckKeyCache.clear();
        this._deckCountCache.clear();
        try {
          previous.close();
        } catch {
          // The replacement is already active; a close failure is harmless.
        }
      });
    }
    return this._fullDictionaryPromise;
  }

  async _waitForFullDictionary() {
    if (!this._bootScopes) return;
    if (!this._fullDictionaryPromise) throw new Error("完整词库仍在准备中");
    await this._fullDictionaryPromise;
  }

  async _initializeUserDatabase() {
    // These are all CREATE IF NOT EXISTS, so running them on an existing user
    // database is harmless.  Versioned migrations then remove data that only
    // belonged to the retired control-group experiment.
    this.userDb.exec(USER_SCHEMA);
    this.userDb.run("PRAGMA foreign_keys = ON");
    let needsPersist = false;
    const reviewLogColumns = asRows(this.userDb, "PRAGMA table_info(review_log)").map((row) => row.name);
    if (reviewLogColumns.includes("experiment_group")) {
      this.userDb.run("BEGIN IMMEDIATE");
      try {
        this.userDb.exec(`
          DROP TABLE IF EXISTS review_log_migrated;
          CREATE TABLE review_log_migrated (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            lexeme_key      TEXT NOT NULL,
            ts              INTEGER NOT NULL,
            rating          INTEGER NOT NULL,
            state_before    TEXT NOT NULL,
            state_after     TEXT NOT NULL,
            param_version   TEXT NOT NULL,
            elapsed_ms      INTEGER,
            queue_type      TEXT
          );
          INSERT INTO review_log_migrated
            (id, lexeme_key, ts, rating, state_before, state_after, param_version, elapsed_ms, queue_type)
          SELECT id, lexeme_key, ts, rating, state_before, state_after, param_version, elapsed_ms, queue_type
          FROM review_log;
          DROP TABLE review_log;
          ALTER TABLE review_log_migrated RENAME TO review_log;
          CREATE INDEX IF NOT EXISTS idx_review_log_ts ON review_log(ts);
          CREATE INDEX IF NOT EXISTS idx_review_log_lexeme ON review_log(lexeme_key, ts);
        `);
        this.userDb.run("COMMIT");
        needsPersist = true;
      } catch (error) {
        try {
          this.userDb.run("ROLLBACK");
        } catch {
          // Keep the original migration error.
        }
        throw error;
      }
    }
    const currentLogColumns = asRows(this.userDb, "PRAGMA table_info(review_log)").map((row) => row.name);
    if (!currentLogColumns.includes("event_id")) {
      this.userDb.run("ALTER TABLE review_log ADD COLUMN event_id TEXT");
      needsPersist = true;
    }
    const missingEventIds = Number(
      asOne(this.userDb, "SELECT count(*) AS count FROM review_log WHERE event_id IS NULL OR event_id = ''").count || 0,
    );
    if (missingEventIds > 0) {
      this.userDb.run(
        "UPDATE review_log SET event_id = 'evt_' || lower(hex(randomblob(16))) WHERE event_id IS NULL OR event_id = ''",
      );
      needsPersist = true;
    }
    this.userDb.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_review_log_event ON review_log(event_id)");
    const settingColumns = asRows(this.userDb, "PRAGMA table_info(settings)").map((row) => row.name);
    if (!settingColumns.includes("updated_at")) {
      this.userDb.run("ALTER TABLE settings ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0");
      needsPersist = true;
    }
    let createdAtRow = asOne(this.userDb, "SELECT value FROM meta WHERE key='created_at'");
    if (!createdAtRow) {
      this.userDb.run("INSERT INTO meta (key, value) VALUES ('created_at', ?)", [new Date().toISOString()]);
      needsPersist = true;
    }
    const versionRow = asOne(this.userDb, "SELECT value FROM meta WHERE key='schema_version'");
    if (!versionRow || versionRow.value !== String(USER_SCHEMA_VERSION)) {
      this.userDb.run(
        "INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [String(USER_SCHEMA_VERSION)],
      );
      needsPersist = true;
    }
    if (!this._userDbExisted) needsPersist = true;
    if (needsPersist) {
      await this._persist();
    }
  }

  async _persist() {
    await this.persistUser(this.userDb.export());
  }

  _transaction(work) {
    // Concurrent AI-hook batches can finish several requests at once.  Serialize
    // SQLite mutations and their complete-database snapshots so an older
    // IndexedDB write can never overtake a newer one.
    const run = this._mutationQueue.then(async () => {
      this.userDb.run("BEGIN IMMEDIATE");
      try {
        const result = await work();
        this.userDb.run("COMMIT");
        await this._persist();
        return result;
      } catch (error) {
        try {
          this.userDb.run("ROLLBACK");
        } catch {
          // A failed ROLLBACK must not hide the original error.
        }
        throw error;
      }
    });
    this._mutationQueue = run.catch(() => {});
    return run;
  }

  _enqueueSyncEvent(eventId, kind, data, clientTs = Date.now()) {
    this.userDb.run(
      `INSERT OR IGNORE INTO sync_outbox (event_id, kind, data_json, client_ts, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [eventId, kind, JSON.stringify(data), Number(clientTs) || 0, Date.now()],
    );
  }

  getDictionaryInfo() {
    if (this._dictionaryInfo) return this._dictionaryInfo;
    const rows = asRows(this.dictDb, "SELECT key, value FROM dict_meta");
    const raw = Object.fromEntries(rows.map((row) => [row.key, row.value]));
    const lexemeCount = Number(raw.lexeme_count || asOne(this.dictDb, "SELECT count(*) AS count FROM lexeme").count);
    const wordlists = this._wordlistRows();
    const decks = [
      { id: "all", label: "全部词库", title: "综合范围", tag: null, kind: "all", count: lexemeCount },
      ...wordlists.map((row) => ({
        id: row.id,
        label: row.label,
        title: row.title,
        tag: row.tag || row.id,
        kind: row.kind,
        count: this._deckCount(row.id),
        sourceName: row.source_name || "",
        sourceUrl: row.source_url || "",
        sourceLicense: row.source_license || "",
        sourceLicenseUrl: row.source_license_url || "",
        sourceNote: row.source_note || "",
        sourceFile: row.source_file || "",
        rowCount: Number(row.row_count || 0),
        lookupCount: Number(row.lookup_count || 0),
        excludedCount: Number(row.excluded_count || 0),
        unmatchedCount: Number(row.unmatched_count || 0),
      })),
    ];
    this._dictionaryInfo = {
      schemaVersion: Number(raw.schema_version || 0),
      dataVersion: raw.data_version || "unknown",
      appVersion: raw.app_version || APP_VERSION,
      builtAt: raw.built_at || null,
      lexemeCount,
      coreLexemeCount: Number(raw.core_lexeme_count || lexemeCount),
      wordlistAddedLexemes: Number(raw.wordlist_added_lexemes || 0),
      decks,
      attribution: parseJson(raw.attribution, {}),
      selection: parseJson(raw.selection, {}),
      aiEnrichment: parseJson(raw.ai_enrichment, {}),
    };
    return this._dictionaryInfo;
  }

  _wordlistRows() {
    if (this._wordlists) return this._wordlists;
    const hasTable = asOne(
      this.dictDb,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wordlist'",
    );
    if (!hasTable) {
      // Backward-compatible view for a pre-index dictionary.  New builds
      // always take the wordlist_member branch below.
      this._legacyDeckTags = true;
      this._wordlists = DECKS.filter((deck) => deck.id !== "all").map((deck) => ({
        id: deck.id,
        label: deck.label,
        title: deck.title,
        tag: deck.tag,
        kind: "legacy-ecdict-tag",
        source_name: "ECDICT 考试标签（旧版词库）",
        source_note: "当前词库没有词表索引，沿用旧版标签筛选。",
        row_count: 0,
        lookup_count: 0,
        excluded_count: 0,
        unmatched_count: 0,
      }));
    } else {
      this._wordlists = asRows(
        this.dictDb,
        "SELECT * FROM wordlist ORDER BY sort_order, id",
      );
    }
    return this._wordlists;
  }

  _resolveDeckId(deckId) {
    const id = String(deckId || "");
    if (id === "all") return "all";
    return this._wordlistRows().some((row) => row.id === id) ? id : "all";
  }

  _deckKeys(deckId) {
    const id = this._resolveDeckId(deckId);
    if (id === "all") return null;
    if (this._deckKeyCache.has(id)) return this._deckKeyCache.get(id);
    const wordlists = this._wordlistRows();
    const deck = wordlists.find((item) => item.id === id);
    const keys = this._legacyDeckTags
      ? new Set(
          asRows(
            this.dictDb,
            "SELECT key FROM lexeme WHERE instr(' ' || COALESCE(source_list, '') || ' ', ?) > 0",
            [` ${deck.tag} `],
          ).map((row) => row.key),
        )
      : new Set(
          asRows(
            this.dictDb,
            "SELECT lexeme_key FROM wordlist_member WHERE wordlist_id = ?",
            [id],
          ).map((row) => row.lexeme_key),
        );
    this._deckKeyCache.set(id, keys);
    return keys;
  }

  _deckCount(deckId) {
    const id = this._resolveDeckId(deckId);
    if (id === "all") return this.getDictionaryInfo().lexemeCount;
    if (this._deckCountCache.has(id)) return this._deckCountCache.get(id);
    const deck = this._wordlistRows().find((item) => item.id === id);
    if (deck && deck.member_count !== undefined && deck.member_count !== null) {
      const declared = Number(deck.member_count);
      if (Number.isFinite(declared) && declared >= 0) {
        this._deckCountCache.set(id, declared);
        return declared;
      }
    }
    const count = this._deckKeys(id).size;
    this._deckCountCache.set(id, count);
    return count;
  }

  _scopedCards(cards, deckId) {
    const keys = this._deckKeys(deckId);
    return keys ? cards.filter((item) => keys.has(item.lexemeKey)) : cards;
  }

  _readMemoryHook(lexemeKey) {
    const row = asOne(
      this.userDb,
      "SELECT value, ts FROM ai_cache WHERE key = ?",
      [`${MEMORY_HOOK_CACHE_PREFIX}${lexemeKey}`],
    );
    if (!row) return null;
    const payload = parseJson(row.value, {});
    const hook = typeof payload?.memory_hook === "string" ? payload.memory_hook.trim() : "";
    if (!hook) return null;
    return {
      hook,
      model: typeof payload.model === "string" ? payload.model : "",
      generatedAt: typeof payload.generated_at === "string" ? payload.generated_at : null,
      ts: Number(row.ts) || null,
    };
  }

  _readOriginExplanation(lexemeKey) {
    const row = asOne(
      this.userDb,
      "SELECT value, ts FROM ai_cache WHERE key = ?",
      [`${ORIGIN_EXPLANATION_CACHE_PREFIX}${lexemeKey}`],
    );
    if (!row) return null;
    const payload = parseJson(row.value, {});
    const explanation =
      typeof payload?.explanation === "string" ? payload.explanation.trim() : "";
    if (!explanation) return null;
    return {
      explanation,
      model: typeof payload.model === "string" ? payload.model : "",
      generatedAt: typeof payload.generated_at === "string" ? payload.generated_at : null,
      ts: Number(row.ts) || null,
    };
  }

  _applyUserAiCache(lexeme) {
    const cachedHook = this._readMemoryHook(lexeme.key);
    if (cachedHook) {
      lexeme.memoryHook = cachedHook.hook;
      lexeme.memoryHookSource = "ai";
    }
    const cachedExplanation = this._readOriginExplanation(lexeme.key);
    if (cachedExplanation) {
      lexeme.originExplanation = cachedExplanation.explanation;
      lexeme.originExplanationSource = "ai";
    }
    return lexeme;
  }

  _lexemeFromRow(row) {
    if (!row) return null;
    return {
      key: row.key,
      word: row.word,
      pos: row.pos,
      etyNum: Number(row.ety_num),
      phonetic: row.phonetic || "",
      definitionEn: row.definition_en || "",
      definitionCn: row.definition_cn || "",
      definitionCnFull: row.definition_cn_full || row.definition_cn || "",
      definitionCnSource: row.definition_cn_source || "ecdict",
      examples: parseJson(row.examples_json, []) || [],
      frequency: Number(row.frequency),
      sourceList: row.source_list || "",
      etymologyNote: row.etymology_note || "",
      etymologyNoteSource: row.etymology_note_source || null,
      partsNote: row.parts_note || "",
      partsNoteSource: row.parts_note_source || null,
      partsStatus: row.parts_status || null,
      memoryHook: "",
      memoryHookSource: null,
      originExplanation: "",
      originExplanationSource: null,
    };
  }

  getLexemes(keys) {
    if (!keys.length) return [];
    const rows = asRows(
      this.dictDb,
      `SELECT * FROM lexeme WHERE key IN (${placeholders(keys.length)})`,
      keys,
    );
    const byKey = new Map(
      rows.map((row) => [row.key, this._applyUserAiCache(this._lexemeFromRow(row))]),
    );
    return keys.map((key) => byKey.get(key)).filter(Boolean);
  }

  async getLexeme(key) {
    if (this._bootLexemeKeys && !this._bootLexemeKeys.has(key)) {
      await this._waitForFullDictionary();
    }
    const row = asOne(this.dictDb, "SELECT * FROM lexeme WHERE key = ?", [key]);
    if (!row) return null;
    const lexeme = this._lexemeFromRow(row);
    const links = asRows(
      this.dictDb,
      "SELECT id, rel_type, lang, form, gloss, seq, source FROM etymology_link WHERE lexeme_key = ? ORDER BY seq, id",
      [key],
    );
    const parts = asRows(
      this.dictDb,
      "SELECT id, part, kind, meaning, source, reviewed, seq FROM word_part WHERE lexeme_key = ? ORDER BY seq, id",
      [key],
    );
    lexeme.etymology = links.map((link) => ({
      id: Number(link.id),
      relType: link.rel_type,
      lang: link.lang,
      form: link.form,
      gloss: link.gloss,
      seq: Number(link.seq),
      source: link.source,
    }));
    lexeme.parts = parts.map((part) => ({
      id: Number(part.id),
      part: part.part,
      kind: part.kind,
      meaning: part.meaning,
      source: part.source,
      reviewed: Boolean(part.reviewed),
      seq: Number(part.seq),
    }));
    return this._applyUserAiCache(lexeme);
  }

  async getRootSiblings(part, excludeKey) {
    // The bootstrap dictionary only contains the first-day words, so a root
    // sibling list would be misleadingly incomplete.  Wait for the full data.
    if (this._bootScopes) await this._waitForFullDictionary();
    const normalized = normalizeRoot(part);
    if (!normalized) return [];
    const rows = asRows(
      this.dictDb,
      `SELECT l.key, l.word, l.pos, l.definition_cn, l.frequency
       FROM root_index r JOIN lexeme l ON l.key = r.lexeme_key
       WHERE r.part = ? AND r.lexeme_key <> ?
       ORDER BY l.frequency, l.word LIMIT 24`,
      [normalized, excludeKey],
    );
    return rows.map((row) => ({
      key: row.key,
      word: row.word,
      pos: row.pos,
      definitionCn: row.definition_cn,
      frequency: Number(row.frequency),
    }));
  }

  _cardFromRow(row) {
    if (!row) return null;
    return {
      lexemeKey: row.lexeme_key,
      taskType: row.task_type,
      card: JSON.parse(row.fsrs_state),
      firstLearnedAt: row.first_learned_at === null ? null : Number(row.first_learned_at),
      lastRating: row.last_rating === null ? null : Number(row.last_rating),
      paramVersion: row.param_version,
      updatedAt: row.updated_at === null ? null : Number(row.updated_at),
    };
  }

  async getCard(key) {
    return this._cardFromRow(asOne(this.userDb, "SELECT * FROM card WHERE lexeme_key = ?", [key]));
  }

  async getCards() {
    return asRows(this.userDb, "SELECT * FROM card ORDER BY lexeme_key").map((row) => this._cardFromRow(row));
  }

  async hasLearningHistory() {
    const row = asOne(
      this.userDb,
      "SELECT ((SELECT count(*) FROM card) + (SELECT count(*) FROM review_log)) AS count",
    );
    return Number(row.count) > 0;
  }

  async getSettings() {
    const stored = Object.fromEntries(
      asRows(this.userDb, "SELECT key, value FROM settings").map((row) => [row.key, row.value]),
    );
    return normalizeSettings({
      dailyNewWords: stored.dailyNewWords ?? DEFAULT_SETTINGS.dailyNewWords,
      dailyReviewLimit: stored.dailyReviewLimit ?? DEFAULT_SETTINGS.dailyReviewLimit,
      dailyTaskLimit: stored.dailyTaskLimit ?? DEFAULT_SETTINGS.dailyTaskLimit,
      breakEvery: stored.breakEvery ?? DEFAULT_SETTINGS.breakEvery,
      examDate: stored.examDate ?? DEFAULT_SETTINGS.examDate,
    });
  }

  async setSettings(settings) {
    const normalized = normalizeSettings(settings);
    const now = Date.now();
    await this._transaction(() => {
      for (const [key, value] of Object.entries(normalized)) {
        this.userDb.run(
          `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          [key, String(value), now],
        );
        if (this._syncActive) {
          this._enqueueSyncEvent(
            newSyncEventId(),
            "setting",
            { key, value: String(value), updatedAt: now },
            now,
          );
        }
      }
    });
    return normalized;
  }

  /**
   * JSON-valued user preferences live beside plan settings in the settings
   * table, so existing backups already carry them without a schema change.
   */
  async getPreference(key, fallback = null) {
    const row = asOne(this.userDb, "SELECT value FROM settings WHERE key = ?", [key]);
    if (!row) return fallback;
    return parseJson(row.value, fallback);
  }

  async setPreference(key, value) {
    const serialized = JSON.stringify(value);
    const now = Date.now();
    await this._transaction(() => {
      this.userDb.run(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        [key, serialized, now],
      );
      if (this._syncActive && key !== AI_SERVICE_CONFIG_KEY) {
        this._enqueueSyncEvent(
          newSyncEventId(),
          "setting",
          { key, value: serialized, updatedAt: now },
          now,
        );
      }
    });
    return value;
  }

  /** Cache a user-generated memory hook; hooks are never bundled into dict.sqlite. */
  async saveMemoryHook(lexemeKey, hook, { model = "", now = Date.now() } = {}) {
    if (!lexemeKey) throw new TypeError("lexemeKey is required");
    const text = String(hook || "").trim().slice(0, 240);
    if (!text) throw new TypeError("memory hook is empty");
    if (!asOne(this.dictDb, "SELECT key FROM lexeme WHERE key = ?", [lexemeKey])) {
      throw new RangeError(`unknown lexeme: ${lexemeKey}`);
    }
    const payload = {
      memory_hook: text,
      model: String(model || "").slice(0, 100),
      generated_at: new Date(now).toISOString(),
    };
    const cacheKey = `${MEMORY_HOOK_CACHE_PREFIX}${lexemeKey}`;
    const serialized = JSON.stringify(payload);
    await this._transaction(() => {
      this.userDb.run(
        `INSERT INTO ai_cache (key, value, ts) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts`,
        [cacheKey, serialized, now],
      );
      if (this._syncActive) {
        this._enqueueSyncEvent(
          newSyncEventId(),
          "ai_cache",
          { key: cacheKey, value: serialized, ts: now },
          now,
        );
      }
    });
    return { lexemeKey, memoryHook: text, model: payload.model, generatedAt: payload.generated_at };
  }

  /** Cache a user-generated etymology explanation for one word. */
  async saveOriginExplanation(lexemeKey, explanation, { model = "", now = Date.now() } = {}) {
    if (!lexemeKey) throw new TypeError("lexemeKey is required");
    const text = String(explanation || "").trim().slice(0, 2500);
    if (!text) throw new TypeError("origin explanation is empty");
    if (!asOne(this.dictDb, "SELECT key FROM lexeme WHERE key = ?", [lexemeKey])) {
      throw new RangeError(`unknown lexeme: ${lexemeKey}`);
    }
    const payload = {
      explanation: text,
      model: String(model || "").slice(0, 100),
      generated_at: new Date(now).toISOString(),
    };
    const cacheKey = `${ORIGIN_EXPLANATION_CACHE_PREFIX}${lexemeKey}`;
    const serialized = JSON.stringify(payload);
    await this._transaction(() => {
      this.userDb.run(
        `INSERT INTO ai_cache (key, value, ts) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts`,
        [cacheKey, serialized, now],
      );
      if (this._syncActive) {
        this._enqueueSyncEvent(
          newSyncEventId(),
          "ai_cache",
          { key: cacheKey, value: serialized, ts: now },
          now,
        );
      }
    });
    return {
      lexemeKey,
      originExplanation: text,
      model: payload.model,
      generatedAt: payload.generated_at,
    };
  }

  /** Words in the selected deck that do not yet have a user-generated hook. */
  getMemoryHookTargets(deckId = "all") {
    const generated = new Set(
      asRows(this.userDb, "SELECT key FROM ai_cache WHERE key LIKE ?", [`${MEMORY_HOOK_CACHE_PREFIX}%`])
        .map((row) => row.key.slice(MEMORY_HOOK_CACHE_PREFIX.length)),
    );
    const scoped = this._deckKeys(deckId);
    return asRows(
      this.dictDb,
      "SELECT key, word, pos, definition_cn, phonetic FROM lexeme ORDER BY frequency, word",
    )
      .filter((row) => (!scoped || scoped.has(row.key)) && !generated.has(row.key))
      .map((row) => ({
        key: row.key,
        word: row.word,
        pos: row.pos,
        definitionCn: row.definition_cn || "",
        phonetic: row.phonetic || "",
      }));
  }

  async getCounts(now = Date.now(), { deck = "all" } = {}) {
    const [start, end] = localDayBounds(now);
    const lexemeTotal = this._deckCount(deck);
    const cards = this._scopedCards(await this.getCards(), deck);
    const firstLearnedToday = cards.filter(
      (item) => item.firstLearnedAt !== null && item.firstLearnedAt >= start && item.firstLearnedAt < end,
    ).length;
    return {
      lexemeTotal,
      introducedTotal: cards.length,
      remainingNew: Math.max(0, lexemeTotal - cards.length),
      introducedToday: firstLearnedToday,
    };
  }

  async _newKeysInPriorityOrder(limit, deck = "all") {
    if (limit <= 0) return [];
    const existingRows = asRows(this.userDb, "SELECT lexeme_key FROM card");
    const existing = new Set(existingRows.map((row) => row.lexeme_key));
    const deckId = this._resolveDeckId(deck);
    let candidates;
    let rootScopeKeys = null;
    if (this._bootScopes) {
      const scopeKeys = this._bootScopes.get(deckId);
      rootScopeKeys = deckId === "all" ? null : scopeKeys || new Set();
      const scopedRows = scopeKeys
        ? asRows(
            this.dictDb,
            `SELECT l.key, l.word, l.frequency
             FROM boot_scope b JOIN lexeme l ON l.key = b.lexeme_key
             WHERE b.scope = ?
             ORDER BY l.frequency, l.word`,
            [deckId],
          )
        : [];
      candidates = scopedRows.filter((row) => !existing.has(row.key));
      // Every scope ships with its first 600 new words (the daily maximum).
      // If a later day asks for words beyond that seed, wait for the complete
      // dictionary instead of returning a subtly different ordering.
      if (candidates.length < limit) {
        await this._waitForFullDictionary();
        return this._newKeysInPriorityOrder(limit, deckId);
      }
    } else {
      const deckKeys = this._deckKeys(deckId);
      rootScopeKeys = deckKeys;
      const allLexemes = asRows(this.dictDb, "SELECT key, word, frequency FROM lexeme ORDER BY frequency, word")
        .filter((row) => !deckKeys || deckKeys.has(row.key));
      candidates = allLexemes.filter((row) => !existing.has(row.key));
    }
    if (!existing.size || !candidates.length) {
      return candidates.slice(0, limit).map((row) => row.key);
    }
    const rootRows = asRows(this.dictDb, "SELECT part, lexeme_key FROM root_index");
    const rootsByKey = new Map();
    for (const row of rootRows) {
      if (!rootsByKey.has(row.lexeme_key)) rootsByKey.set(row.lexeme_key, new Set());
      rootsByKey.get(row.lexeme_key).add(row.part);
    }
    const learnedRoots = new Set();
    for (const key of existing) {
      if (rootScopeKeys && !rootScopeKeys.has(key)) continue;
      for (const root of rootsByKey.get(key) || []) learnedRoots.add(root);
    }
    const scored = candidates.map((row, index) => {
      let shared = 0;
      for (const root of rootsByKey.get(row.key) || []) if (learnedRoots.has(root)) shared += 1;
      return { key: row.key, index, shared };
    });
    scored.sort((a, b) => b.shared - a.shared || a.index - b.index);
    return scored.slice(0, limit).map((row) => row.key);
  }

  async getTodayQueue(nowMs, { newTarget = 20, reviewLimit = 120, taskLimit = 600, deck = "all" } = {}) {
    const [dayStart, dayEnd] = localDayBounds(nowMs);
    const deckId = this._resolveDeckId(deck);
    const deckKeys = this._deckKeys(deckId);
    const cards = this._scopedCards(await this.getCards(), deckId);
    const dueCards = cards
      .filter((item) => Date.parse(item.card.dueAt) <= nowMs)
      .sort((a, b) => Date.parse(a.card.dueAt) - Date.parse(b.card.dueAt) || a.lexemeKey.localeCompare(b.lexemeKey));

    const logged = asRows(
      this.userDb,
      "SELECT lexeme_key, state_before, queue_type FROM review_log WHERE ts >= ? AND ts < ?",
      [dayStart, dayEnd],
    ).filter((log) => !deckKeys || deckKeys.has(log.lexeme_key));
    const reviewsDoneToday = logged.filter((log) => {
      if (log.queue_type) return log.queue_type !== "new";
      return Number(parseJson(log.state_before, {}).state || 0) !== 0;
    }).length;
    const completedToday = logged.length;
    const taskAllowance = Math.max(0, taskLimit - completedToday);
    const reviewAllowance = Math.max(0, reviewLimit - reviewsDoneToday);
    // Total task budget is applied before new words: overdue reviews always
    // win, and new words only fill what remains of today's ~600-task budget.
    const dueAllowance = Math.min(reviewAllowance, taskAllowance);
    const dueQueued = dueCards.slice(0, dueAllowance);
    const duePostponed = dueCards.length - dueQueued.length;

    const introducedToday = cards.filter(
      (item) => item.firstLearnedAt !== null && item.firstLearnedAt >= dayStart && item.firstLearnedAt < dayEnd,
    ).length;
    const newQuota = Math.max(0, newTarget - introducedToday);
    const newAllowance = Math.min(newQuota, Math.max(0, taskAllowance - dueQueued.length));
    const newKeys = await this._newKeysInPriorityOrder(newAllowance, deckId);
    // Queue items carry the complete lexeme object (including separated
    // etymology links and word parts), so the UI never has to reach into the
    // dictionary database directly.
    const lexemes = new Map();
    for (const key of [...dueQueued.map((item) => item.lexemeKey), ...newKeys]) {
      if (!lexemes.has(key)) {
        const lexeme = await this.getLexeme(key);
        if (lexeme) lexemes.set(key, lexeme);
      }
    }

    const queue = [
      ...dueQueued.map((item) => ({ type: "review", key: item.lexemeKey, lexeme: lexemes.get(item.lexemeKey), card: item.card })),
      ...newKeys.map((key) => ({ type: "new", key, lexeme: lexemes.get(key), card: null })),
    ].filter((item) => item.lexeme);
    const futureDue = cards
      .filter((item) => Date.parse(item.card.dueAt) > nowMs)
      .map((item) => Date.parse(item.card.dueAt))
      .sort((a, b) => a - b);
    return {
      queue,
      dueTotal: dueCards.length,
      dueQueued: dueQueued.length,
      duePostponed,
      reviewsDoneToday,
      completedToday,
      reviewLimit,
      reviewAllowance,
      taskLimit,
      taskAllowance,
      taskLimitReached: taskAllowance === 0,
      newTarget,
      newQuota,
      newAllowance,
      introducedToday,
      newQueued: newKeys.length,
      remainingNew: Math.max(0, this._deckCount(deckId) - cards.length),
      totalCards: cards.length,
      totalLexemes: this._deckCount(deckId),
      deck: deckId,
      nextDueAt: futureDue[0] ?? null,
    };
  }

  async getTodayLogs(nowMs, { deck = "all" } = {}) {
    const [dayStart, dayEnd] = localDayBounds(nowMs);
    const deckKeys = this._deckKeys(deck);
    return asRows(
      this.userDb,
      "SELECT id, lexeme_key, ts, rating, elapsed_ms, queue_type FROM review_log WHERE ts >= ? AND ts < ? ORDER BY ts",
      [dayStart, dayEnd],
    )
      .filter((row) => !deckKeys || deckKeys.has(row.lexeme_key))
      .map((row) => ({
        id: Number(row.id),
        lexemeKey: row.lexeme_key,
        ts: Number(row.ts),
        rating: Number(row.rating),
        elapsedMs: row.elapsed_ms === null ? null : Number(row.elapsed_ms),
        queueType: row.queue_type,
      }));
  }

  previewRatings(card, nowMs) {
    const preview = this.scheduler.preview({ card: reviveFsrsCard(card), now: new Date(nowMs) });
    return [...preview].map((item) => ({
      grade: item.grade,
      dueAt: Date.parse(item.card.dueAt),
      card: item.card,
    }));
  }

  async saveReview({ lexemeKey, rating, now = Date.now(), elapsedMs = 0, queueType = "new" }) {
    if (![1, 2, 3, 4].includes(Number(rating))) throw new RangeError("rating must be Again/Hard/Good/Easy (1-4)");
    if (!lexemeKey) throw new TypeError("lexemeKey is required");
    const existing = await this.getCard(lexemeKey);
    const beforeCard = existing
      ? reviveFsrsCard(existing.card)
      : await this.scheduler.newCard({ now: new Date(now) });
    // A stable card id keeps independently replayed FSRS state canonical across
    // devices; scheduling itself is keyed by lexeme_key, not this UUID.
    beforeCard.cardId = lexemeKey;
    const result = await this.scheduler.review({ card: beforeCard, grade: Number(rating), now: new Date(now) });
    const afterCard = result.card;
    const firstLearnedAt = existing?.firstLearnedAt ?? now;
    const stateBefore = JSON.stringify(beforeCard);
    const stateAfter = JSON.stringify(afterCard);
    const elapsed = Math.max(0, Math.round(Number(elapsedMs) || 0));
    const eventId = newSyncEventId();
    const normalizedQueueType = String(queueType || "new").slice(0, 30);

    const logId = await this._transaction(() => {
      this.userDb.run(
        `INSERT INTO card (lexeme_key, task_type, fsrs_state, first_learned_at, last_rating, param_version, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(lexeme_key) DO UPDATE SET
           fsrs_state = excluded.fsrs_state,
           last_rating = excluded.last_rating,
           param_version = excluded.param_version,
           updated_at = excluded.updated_at`,
        [lexemeKey, existing?.taskType || TASK_TYPE, stateAfter, firstLearnedAt, Number(rating), PARAM_VERSION, now],
      );
      this.userDb.run(
        `INSERT INTO review_log
           (event_id, lexeme_key, ts, rating, state_before, state_after, param_version, elapsed_ms, queue_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [eventId, lexemeKey, now, Number(rating), stateBefore, stateAfter, PARAM_VERSION, elapsed, normalizedQueueType],
      );
      if (this._syncActive) {
        this._enqueueSyncEvent(
          eventId,
          "review",
          {
            lexemeKey,
            ts: now,
            rating: Number(rating),
            elapsedMs: Math.min(86400000, elapsed),
            queueType: normalizedQueueType,
            paramVersion: PARAM_VERSION,
          },
          now,
        );
      }
      return Number(asOne(this.userDb, "SELECT last_insert_rowid() AS id").id);
    });
    return {
      card: JSON.parse(stateAfter),
      beforeCard: JSON.parse(stateBefore),
      revlog: result.revlog,
      reviewLogId: logId,
      syncEventId: eventId,
    };
  }

  setSyncActive(active) {
    this._syncActive = Boolean(active);
  }

  async clearSyncOutbox() {
    await this._transaction(() => {
      this.userDb.run("DELETE FROM sync_outbox");
    });
  }

  /**
   * Joining an existing space adopts its settings: older local timestamps let
   * the remote LWW setting events win without touching the local AI config.
   */
  async markLocalSettingsOlderForJoin() {
    await this._transaction(() => {
      this.userDb.run("UPDATE settings SET updated_at = 0 WHERE key <> ?", [AI_SERVICE_CONFIG_KEY]);
    });
  }

  countPendingSyncEvents() {
    const row = asOne(this.userDb, "SELECT count(*) AS count FROM sync_outbox");
    return Number(row?.count || 0);
  }

  getPendingSyncEvents(limit = 200) {
    const safeLimit = Math.min(500, Math.max(1, Number(limit) || 200));
    const rows = asRows(
      this.userDb,
      `SELECT event_id, kind, data_json, client_ts
       FROM sync_outbox ORDER BY created_at, event_id LIMIT ?`,
      [safeLimit],
    );
    const events = [];
    for (const row of rows) {
      const data = parseJson(row.data_json, null);
      if (!data || typeof data !== "object" || Array.isArray(data)) continue;
      events.push({
        id: row.event_id,
        kind: row.kind,
        data,
        clientTs: Number(row.client_ts) || 0,
      });
    }
    return events;
  }

  async acknowledgeSyncEvents(eventIds) {
    const ids = [...new Set((Array.isArray(eventIds) ? eventIds : []).map((id) => String(id)))];
    if (!ids.length) return 0;
    await this._transaction(() => {
      for (let index = 0; index < ids.length; index += 100) {
        const chunk = ids.slice(index, index + 100);
        this.userDb.run(
          `DELETE FROM sync_outbox WHERE event_id IN (${placeholders(chunk.length)})`,
          chunk,
        );
      }
    });
    return ids.length;
  }

  /**
   * Queue a complete local snapshot for a newly paired sync space. Used only
   * when creating/joining a space; later changes append to the outbox.
   */
  async prepareFullSync({ includeSettings = true } = {}) {
    const counts = { reviews: 0, settings: 0, aiCache: 0 };
    await this._transaction(() => {
      this.userDb.run("DELETE FROM sync_outbox");
      const logs = asRows(
        this.userDb,
        `SELECT id, event_id, lexeme_key, ts, rating, elapsed_ms, queue_type, param_version
         FROM review_log ORDER BY ts, event_id`,
      );
      for (const row of logs) {
        let eventId = row.event_id;
        if (!eventId) {
          eventId = newSyncEventId();
          this.userDb.run("UPDATE review_log SET event_id = ? WHERE id = ?", [eventId, row.id]);
        }
        this._enqueueSyncEvent(
          eventId,
          "review",
          {
            lexemeKey: row.lexeme_key,
            ts: Number(row.ts),
            rating: Number(row.rating),
            elapsedMs: Math.min(86400000, Math.max(0, Math.round(Number(row.elapsed_ms) || 0))),
            queueType: String(row.queue_type || "new").slice(0, 30),
            paramVersion: String(row.param_version || PARAM_VERSION).slice(0, 100),
          },
          Number(row.ts),
        );
        counts.reviews += 1;
      }
      if (includeSettings) {
        const settings = asRows(this.userDb, "SELECT key, value, updated_at FROM settings ORDER BY key");
        for (const row of settings) {
          if (row.key === AI_SERVICE_CONFIG_KEY) continue;
          const updatedAt = Number(row.updated_at) || 0;
          this._enqueueSyncEvent(
            newSyncEventId(),
            "setting",
            { key: row.key, value: String(row.value), updatedAt },
            updatedAt,
          );
          counts.settings += 1;
        }
      }
      const caches = asRows(this.userDb, "SELECT key, value, ts FROM ai_cache ORDER BY key");
      for (const row of caches) {
        const ts = Number(row.ts) || 0;
        this._enqueueSyncEvent(
          newSyncEventId(),
          "ai_cache",
          { key: row.key, value: String(row.value), ts },
          ts,
        );
        counts.aiCache += 1;
      }
    });
    this._syncActive = true;
    return counts;
  }

  async _replayReviewLogs(sortedEvents) {
    const states = new Map();
    if (!sortedEvents.length) return { states, finalState: null };
    let card = await this.scheduler.newCard({ now: new Date(sortedEvents[0].ts) });
    card.cardId = sortedEvents[0].lexeme_key;
    let lastRating = null;
    let updatedAt = null;
    let paramVersion = null;
    for (const event of sortedEvents) {
      const stateBefore = JSON.stringify(card);
      const result = await this.scheduler.review({
        card,
        grade: Number(event.rating),
        now: new Date(event.ts),
      });
      card = result.card;
      states.set(event.event_id, { stateBefore, stateAfter: JSON.stringify(card) });
      lastRating = Number(event.rating);
      updatedAt = event.ts;
      paramVersion = event.param_version;
    }
    return {
      states,
      finalState: JSON.stringify(card),
      firstLearnedAt: sortedEvents[0].ts,
      lastRating,
      updatedAt,
      paramVersion,
    };
  }

  /**
   * Merge remote review/setting/cache events without echoing them back into the
   * outbox. Review cards are replayed from the complete merged event history so
   * concurrent offline reviews of the same word converge deterministically.
   */
  async applyRemoteSyncEvents(rawEvents) {
    const events = [];
    const seen = new Set();
    for (const raw of Array.isArray(rawEvents) ? rawEvents : []) {
      const normalized = normalizeRemoteSyncEvent(raw);
      if (!normalized || seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      events.push(normalized);
    }
    const summary = { reviewEventsAdded: 0, settingsUpdated: 0, aiCacheUpdated: 0, affectedLexemes: 0 };
    if (!events.length) return summary;

    return this._transaction(async () => {
      const newReviewsByLexeme = new Map();
      for (const event of events) {
        if (event.kind !== "review") continue;
        const exists = asOne(this.userDb, "SELECT 1 AS found FROM review_log WHERE event_id = ?", [event.id]);
        if (exists) continue;
        if (!newReviewsByLexeme.has(event.data.lexemeKey)) newReviewsByLexeme.set(event.data.lexemeKey, []);
        newReviewsByLexeme.get(event.data.lexemeKey).push(event);
      }

      for (const [lexemeKey, incoming] of newReviewsByLexeme) {
        const existing = asRows(
          this.userDb,
          `SELECT event_id, lexeme_key, ts, rating, elapsed_ms, queue_type, param_version
           FROM review_log WHERE lexeme_key = ?`,
          [lexemeKey],
        );
        const combined = new Map();
        for (const row of existing) {
          if (!row.event_id) continue;
          combined.set(row.event_id, {
            event_id: row.event_id,
            lexeme_key: row.lexeme_key,
            ts: Number(row.ts),
            rating: Number(row.rating),
            elapsed_ms: Number(row.elapsed_ms) || 0,
            queue_type: row.queue_type || "new",
            param_version: row.param_version,
          });
        }
        for (const event of incoming) {
          combined.set(event.id, {
            event_id: event.id,
            lexeme_key: lexemeKey,
            ts: event.data.ts,
            rating: event.data.rating,
            elapsed_ms: event.data.elapsedMs,
            queue_type: event.data.queueType,
            param_version: event.data.paramVersion,
          });
        }
        const sorted = [...combined.values()].sort(
          (a, b) => a.ts - b.ts || (a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0),
        );
        if (!sorted.length) continue;
        const replay = await this._replayReviewLogs(sorted);
        for (const event of incoming) {
          const replayState = replay.states.get(event.id);
          this.userDb.run(
            `INSERT OR IGNORE INTO review_log
               (event_id, lexeme_key, ts, rating, state_before, state_after, param_version, elapsed_ms, queue_type)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              event.id,
              lexemeKey,
              event.data.ts,
              event.data.rating,
              replayState.stateBefore,
              replayState.stateAfter,
              event.data.paramVersion,
              event.data.elapsedMs,
              event.data.queueType,
            ],
          );
          summary.reviewEventsAdded += 1;
        }
        for (const event of sorted) {
          const replayState = replay.states.get(event.event_id);
          if (!replayState) continue;
          this.userDb.run(
            "UPDATE review_log SET state_before = ?, state_after = ? WHERE event_id = ?",
            [replayState.stateBefore, replayState.stateAfter, event.event_id],
          );
        }
        this.userDb.run(
          `INSERT INTO card
             (lexeme_key, task_type, fsrs_state, first_learned_at, last_rating, param_version, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(lexeme_key) DO UPDATE SET
             fsrs_state = excluded.fsrs_state,
             first_learned_at = excluded.first_learned_at,
             last_rating = excluded.last_rating,
             param_version = excluded.param_version,
             updated_at = excluded.updated_at`,
          [
            lexemeKey,
            TASK_TYPE,
            replay.finalState,
            replay.firstLearnedAt,
            replay.lastRating,
            replay.paramVersion,
            replay.updatedAt,
          ],
        );
        summary.affectedLexemes += 1;
      }

      for (const event of events) {
        if (event.kind === "setting") {
          const { key, value, updatedAt } = event.data;
          const current = asOne(
            this.userDb,
            "SELECT value, updated_at FROM settings WHERE key = ?",
            [key],
          );
          const currentUpdatedAt = Number(current?.updated_at) || 0;
          const currentValue = current ? String(current.value) : "";
          if (
            !current ||
            updatedAt > currentUpdatedAt ||
            (updatedAt === currentUpdatedAt && value > currentValue)
          ) {
            this.userDb.run(
              `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
              [key, value, updatedAt],
            );
            summary.settingsUpdated += 1;
          }
        } else if (event.kind === "ai_cache") {
          const { key, value, ts } = event.data;
          const current = asOne(this.userDb, "SELECT value, ts FROM ai_cache WHERE key = ?", [key]);
          const currentTs = Number(current?.ts) || 0;
          const currentValue = current ? String(current.value) : "";
          if (!current || ts > currentTs || (ts === currentTs && value > currentValue)) {
            this.userDb.run(
              `INSERT INTO ai_cache (key, value, ts) VALUES (?, ?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts`,
              [key, value, ts],
            );
            summary.aiCacheUpdated += 1;
          }
        }
      }
      return summary;
    });
  }

  async exportData() {
    const info = this.getDictionaryInfo();
    const dbCreatedAt = asOne(this.userDb, "SELECT value FROM meta WHERE key='created_at'")?.value || null;
    const data = {
      cards: asRows(this.userDb, "SELECT * FROM card ORDER BY lexeme_key"),
      reviewLogs: asRows(this.userDb, "SELECT * FROM review_log ORDER BY id"),
      userLexemes: asRows(this.userDb, "SELECT * FROM user_lexeme ORDER BY key"),
      aiCache: asRows(this.userDb, "SELECT * FROM ai_cache ORDER BY key"),
      // API keys and service configuration are local secrets; backups must not
      // contain them.  The API cache itself (generated hooks) remains portable.
      settings: asRows(this.userDb, "SELECT * FROM settings ORDER BY key").filter(
        (row) => row.key !== AI_SERVICE_CONFIG_KEY,
      ),
    };
    return buildBackupPayload({
      data,
      dbCreatedAt,
      dictionary: { dataVersion: info.dataVersion, lexemeCount: info.lexemeCount },
    });
  }

  async importData(rawPayload) {
    let payload;
    try {
      payload = typeof rawPayload === "string" ? JSON.parse(rawPayload) : rawPayload;
    } catch {
      throw new BackupError("文件不是有效的 JSON。", "INVALID_JSON");
    }
    const prepared = await prepareBackupImport(payload);
    const { cards, reviewLogs, userLexemes, aiCache, settings } = prepared.data;
    // The shared dictionary keeps a stable lexeme-key space.  Unknown cards are
    // counted for the import summary instead of being silently treated as known.
    const knownKeys = new Set(asRows(this.dictDb, "SELECT key FROM lexeme").map((row) => row.key));
    const missing = cards.filter((card) => !knownKeys.has(card.lexeme_key)).length;
    const localAiConfig = asOne(
      this.userDb,
      "SELECT value FROM settings WHERE key = ?",
      [AI_SERVICE_CONFIG_KEY],
    )?.value;
    const portableSettings = settings.filter((item) => item.key !== AI_SERVICE_CONFIG_KEY);
    const summary = await this._transaction(() => {
      this.userDb.run("DELETE FROM card");
      this.userDb.run("DELETE FROM review_log");
      this.userDb.run("DELETE FROM user_lexeme");
      this.userDb.run("DELETE FROM ai_cache");
      this.userDb.run("DELETE FROM settings");
      this.userDb.run("DELETE FROM sync_outbox");
      for (const card of cards) {
        this.userDb.run(
          `INSERT INTO card (lexeme_key, task_type, fsrs_state, first_learned_at, last_rating, param_version, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            card.lexeme_key,
            card.task_type || TASK_TYPE,
            card.fsrs_state,
            card.first_learned_at ?? null,
            card.last_rating ?? null,
            card.param_version ?? PARAM_VERSION,
            card.updated_at ?? null,
          ],
        );
      }
      for (const log of reviewLogs) {
        const eventId = /^[A-Za-z0-9_-]{8,80}$/.test(String(log.event_id || ""))
          ? String(log.event_id)
          : newSyncEventId();
        this.userDb.run(
          `INSERT INTO review_log
             (id, lexeme_key, ts, rating, state_before, state_after, param_version, elapsed_ms, queue_type, event_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            log.id ?? null,
            log.lexeme_key,
            Number(log.ts),
            Number(log.rating),
            log.state_before,
            log.state_after,
            log.param_version ?? PARAM_VERSION,
            log.elapsed_ms ?? null,
            log.queue_type ?? null,
            eventId,
          ],
        );
      }
      for (const item of userLexemes) {
        this.userDb.run(
          "INSERT INTO user_lexeme (key, definition, enriched_json, source) VALUES (?, ?, ?, ?)",
          [item.key, item.definition ?? null, item.enriched_json ?? null, item.source ?? null],
        );
      }
      for (const item of aiCache) {
        this.userDb.run(
          "INSERT INTO ai_cache (key, value, ts) VALUES (?, ?, ?)",
          [item.key, String(item.value), Number(item.ts) || 0],
        );
      }
      for (const item of portableSettings) {
        this.userDb.run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)", [
          item.key,
          String(item.value),
          Number.isFinite(Number(item.updated_at)) ? Math.max(0, Math.trunc(Number(item.updated_at))) : 0,
        ]);
      }
      // API credentials never travel in a backup.  Keep the credentials that
      // already belong to this browser even while restoring everything else.
      if (localAiConfig !== undefined) {
        this.userDb.run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)", [
          AI_SERVICE_CONFIG_KEY,
          localAiConfig,
          0,
        ]);
      }
      this.userDb.run("DELETE FROM sqlite_sequence WHERE name = 'review_log'");
      if (payload.dbCreatedAt) {
        this.userDb.run(
          "INSERT INTO meta (key, value) VALUES ('created_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          [payload.dbCreatedAt],
        );
      }
      return {
        cards: cards.length,
        reviewLogs: reviewLogs.length,
        settings: portableSettings.length,
        missingLexemes: missing,
        version: prepared.version,
        createdAt: prepared.createdAt || null,
      };
    });
    // Normalize in-memory defaults if a hand-edited/old backup omitted settings.
    return summary;
  }

  async resetLearningData() {
    await this._transaction(() => {
      this.userDb.run("DELETE FROM card");
      this.userDb.run("DELETE FROM review_log");
      this.userDb.run("DELETE FROM sync_outbox WHERE kind = 'review'");
      this.userDb.run("DELETE FROM sqlite_sequence WHERE name = 'review_log'");
    });
  }

  async getReviewStats() {
    const row = asOne(
      this.userDb,
      "SELECT count(*) AS reviews, sum(elapsed_ms) AS elapsed_ms, count(DISTINCT lexeme_key) AS touched FROM review_log",
    );
    return {
      reviews: Number(row.reviews || 0),
      elapsedMs: Number(row.elapsed_ms || 0),
      touched: Number(row.touched || 0),
    };
  }

  close() {
    try {
      this.dictDb.close();
    } finally {
      this.userDb.close();
    }
  }
}
