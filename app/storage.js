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

export const USER_SCHEMA_VERSION = 2;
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
  queue_type      TEXT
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
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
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
    this._assertDictionary();
  }

  static async create(options) {
    const storage = new SqlJsStorage(options);
    await storage._initializeUserDatabase();
    return storage;
  }

  _assertDictionary() {
    const table = asOne(this.dictDb, "SELECT name FROM sqlite_master WHERE type='table' AND name='lexeme'");
    if (!table) throw new Error("dict.sqlite 缺少 lexeme 表");
    this.dictDb.run("PRAGMA query_only = ON");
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
        const result = work();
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
    await this._transaction(() => {
      for (const [key, value] of Object.entries(normalized)) {
        this.userDb.run(
          "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          [key, String(value)],
        );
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
    await this._transaction(() => {
      this.userDb.run(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, serialized],
      );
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
    await this._transaction(() => {
      this.userDb.run(
        `INSERT INTO ai_cache (key, value, ts) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts`,
        [`${MEMORY_HOOK_CACHE_PREFIX}${lexemeKey}`, JSON.stringify(payload), now],
      );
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
    await this._transaction(() => {
      this.userDb.run(
        `INSERT INTO ai_cache (key, value, ts) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts`,
        [`${ORIGIN_EXPLANATION_CACHE_PREFIX}${lexemeKey}`, JSON.stringify(payload), now],
      );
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
    const deckKeys = this._deckKeys(deck);
    const allLexemes = asRows(this.dictDb, "SELECT key, word, frequency FROM lexeme ORDER BY frequency, word")
      .filter((row) => !deckKeys || deckKeys.has(row.key));
    const candidates = allLexemes.filter((row) => !existing.has(row.key));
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
      if (deckKeys && !deckKeys.has(key)) continue;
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
    const result = await this.scheduler.review({ card: beforeCard, grade: Number(rating), now: new Date(now) });
    const afterCard = result.card;
    const firstLearnedAt = existing?.firstLearnedAt ?? now;
    const stateBefore = JSON.stringify(beforeCard);
    const stateAfter = JSON.stringify(afterCard);
    const elapsed = Math.max(0, Math.round(Number(elapsedMs) || 0));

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
           (lexeme_key, ts, rating, state_before, state_after, param_version, elapsed_ms, queue_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [lexemeKey, now, Number(rating), stateBefore, stateAfter, PARAM_VERSION, elapsed, queueType],
      );
      return Number(asOne(this.userDb, "SELECT last_insert_rowid() AS id").id);
    });
    return {
      card: JSON.parse(stateAfter),
      beforeCard: JSON.parse(stateBefore),
      revlog: result.revlog,
      reviewLogId: logId,
    };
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
        this.userDb.run(
          `INSERT INTO review_log
             (id, lexeme_key, ts, rating, state_before, state_after, param_version, elapsed_ms, queue_type)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        this.userDb.run("INSERT INTO settings (key, value) VALUES (?, ?)", [item.key, String(item.value)]);
      }
      // API credentials never travel in a backup.  Keep the credentials that
      // already belong to this browser even while restoring everything else.
      if (localAiConfig !== undefined) {
        this.userDb.run("INSERT INTO settings (key, value) VALUES (?, ?)", [AI_SERVICE_CONFIG_KEY, localAiConfig]);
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
