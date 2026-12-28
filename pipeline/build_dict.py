"""Build the read-only dictionary database used by the product.

Usage:
    python pipeline/build_dict.py

Inputs:
    stardict.db                         ECDICT (word list + Chinese meanings)
    .pipeline-cache/kaikki_records.jsonl  trimmed kaikki cache (see extract_kaikki.py)
    .pipeline-cache/kaikki_wordlist_records.jsonl  imported-list kaikki cache
    data/wordlists/index.json          word-list rosters and provenance
    pipeline/data/ai_enrichment.json    optional, explicitly source='ai'

Output:
    app/data/dict.sqlite                product reads this file only
    data/selection.json                 reproducible selection provenance record
"""

from __future__ import annotations

import json
import os
import sqlite3
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from select_words import select_words, write_selection
from sources import ROOT, SELECT_COUNT
from wordlists import build_wordlist_index
from build_runtime import build_runtime_assets


OUTPUT_DB = ROOT / "app" / "data" / "dict.sqlite"
AI_ENRICHMENT = ROOT / "pipeline" / "data" / "ai_enrichment.json"

APP_VERSION = "0.7.0"
DICT_SCHEMA_VERSION = 4
DATA_VERSION = "exam-index-v2"

ATTRIBUTION = {
    "kaikki": {
        "name": "kaikki.org / Wiktionary",
        "url": "https://kaikki.org/dictionary/English/",
        "license": "CC BY-SA 4.0",
        "license_url": "https://creativecommons.org/licenses/by-sa/4.0/",
        "note": "词源关系、英英释义、例句、音标与词典现代构词来自该词典的离线抽取。",
    },
    "ecdict": {
        "name": "ECDICT",
        "url": "https://github.com/skywind3000/ECDICT",
        "note": "用于 CET4/CET6/IELTS/TOEFL/GRE/GK/KY 标签筛选、词频排序与中文释义；例句字段为空，未用于例句。",
    },
    "english_vocabulary": {
        "name": "english-vocabulary · 考试词表",
        "url": "https://github.com/KyleBing/english-vocabulary",
        "license": "BSD-3-Clause",
        "license_url": "https://github.com/KyleBing/english-vocabulary/blob/master/LICENSE",
        "note": "CET4、CET6、雅思、考研四套词表的词头范围索引；另有一条雅思短语的中文释义取自词表原文并在卡片标明。英语释义、词源和例句来自 kaikki/Wiktionary，中文释义主要来自 ECDICT；这些词表不是官方考纲。",
    },
}


SCHEMA = """
CREATE TABLE dict_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE lexeme (
  key                    TEXT PRIMARY KEY,
  word                   TEXT NOT NULL,
  pos                    TEXT,
  ety_num                INTEGER NOT NULL DEFAULT 1,
  phonetic               TEXT,
  definition_en          TEXT,
  definition_cn          TEXT,
  definition_cn_full     TEXT,
  definition_cn_source   TEXT NOT NULL DEFAULT 'ecdict'
                         CHECK (definition_cn_source IN ('ecdict', 'wordlist')),
  examples_json          TEXT NOT NULL DEFAULT '[]',
  frequency              INTEGER,
  source_list            TEXT,
  etymology_note         TEXT,
  etymology_note_source  TEXT,
  parts_note             TEXT,
  parts_note_source      TEXT CHECK (parts_note_source IN ('dict', 'manual', 'ai')),
  parts_status           TEXT NOT NULL DEFAULT 'pending'
                         CHECK (parts_status IN ('dict', 'ai', 'whole', 'pending'))
);

CREATE TABLE etymology_link (
  id         INTEGER PRIMARY KEY,
  lexeme_key TEXT NOT NULL REFERENCES lexeme(key) ON DELETE CASCADE,
  rel_type   TEXT NOT NULL CHECK (rel_type IN ('inherited', 'borrowed', 'derived')),
  lang       TEXT NOT NULL,
  form       TEXT NOT NULL DEFAULT '',
  gloss      TEXT NOT NULL DEFAULT '',
  seq        INTEGER NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('dict', 'manual', 'ai'))
);

CREATE TABLE word_part (
  id         INTEGER PRIMARY KEY,
  lexeme_key TEXT NOT NULL REFERENCES lexeme(key) ON DELETE CASCADE,
  part       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('prefix', 'root', 'suffix', 'base')),
  meaning    TEXT NOT NULL DEFAULT '',
  source     TEXT NOT NULL CHECK (source IN ('dict', 'manual', 'ai')),
  reviewed   INTEGER NOT NULL DEFAULT 0 CHECK (reviewed IN (0, 1)),
  seq        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE root_index (
  part       TEXT NOT NULL,
  lexeme_key TEXT NOT NULL REFERENCES lexeme(key) ON DELETE CASCADE,
  PRIMARY KEY (part, lexeme_key)
);

CREATE TABLE wordlist (
  id                 TEXT PRIMARY KEY,
  label              TEXT NOT NULL,
  title              TEXT NOT NULL,
  sort_order         INTEGER NOT NULL DEFAULT 100,
  kind               TEXT NOT NULL,
  source_name        TEXT,
  source_url         TEXT,
  source_license     TEXT,
  source_license_url TEXT,
  source_file        TEXT,
  source_sha256      TEXT,
  source_note        TEXT,
  imported_at        TEXT,
  row_count          INTEGER NOT NULL DEFAULT 0,
  lookup_count       INTEGER NOT NULL DEFAULT 0,
  member_count       INTEGER NOT NULL DEFAULT 0,
  excluded_count     INTEGER NOT NULL DEFAULT 0,
  unmatched_count    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE wordlist_entry (
  id            INTEGER PRIMARY KEY,
  wordlist_id   TEXT NOT NULL REFERENCES wordlist(id) ON DELETE CASCADE,
  seq           INTEGER NOT NULL,
  raw_word      TEXT NOT NULL,
  lookup_word   TEXT NOT NULL,
  source_group  TEXT,
  match_type    TEXT NOT NULL
                CHECK (match_type IN ('existing', 'added', 'fallback', 'excluded', 'unmatched')),
  lexeme_key    TEXT REFERENCES lexeme(key) ON DELETE SET NULL,
  note          TEXT
);

CREATE TABLE wordlist_member (
  wordlist_id TEXT NOT NULL REFERENCES wordlist(id) ON DELETE CASCADE,
  lexeme_key  TEXT NOT NULL REFERENCES lexeme(key) ON DELETE CASCADE,
  PRIMARY KEY (wordlist_id, lexeme_key)
);

CREATE INDEX idx_lexeme_frequency ON lexeme(frequency, word);
CREATE INDEX idx_etymology_lexeme ON etymology_link(lexeme_key, seq);
CREATE INDEX idx_word_part_lexeme ON word_part(lexeme_key, seq);
CREATE INDEX idx_root_index_part ON root_index(part);
CREATE INDEX idx_wordlist_sort ON wordlist(sort_order, id);
CREATE INDEX idx_wordlist_entry_list ON wordlist_entry(wordlist_id, seq);
CREATE INDEX idx_wordlist_entry_lookup ON wordlist_entry(lookup_word);
CREATE INDEX idx_wordlist_member_key ON wordlist_member(lexeme_key);
"""


def load_ai_enrichment() -> dict[str, Any]:
    if not AI_ENRICHMENT.exists():
        return {"items": {}}
    try:
        # Tolerate a UTF-8 BOM (common when a Windows editor touches the file).
        payload = json.loads(AI_ENRICHMENT.read_text(encoding="utf-8-sig"))
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid AI enrichment JSON: {AI_ENRICHMENT}: {exc}") from exc
    items = payload.get("items")
    if not isinstance(items, dict):
        raise ValueError("AI enrichment must contain an 'items' object keyed by lexeme key")
    return payload


def clean_ai_parts(raw_parts: Any) -> list[dict[str, str]]:
    parts: list[dict[str, str]] = []
    if not isinstance(raw_parts, list):
        return parts
    for raw in raw_parts:
        if not isinstance(raw, dict):
            continue
        part = str(raw.get("part") or "").strip()
        kind = str(raw.get("kind") or "root").strip().lower()
        meaning = str(raw.get("meaning") or "").strip()
        if not part or len(part) > 32 or kind not in {"prefix", "root", "suffix", "base"}:
            continue
        parts.append({"part": part, "kind": kind, "meaning": meaning[:60]})
    # A single fragment is not a useful decomposition; fall back to dictionary
    # parts (if any) instead of displaying a degenerate "analysis".
    return parts[:6] if len(parts) >= 2 else []


def root_key(part: str) -> str:
    return part.strip().strip("-").casefold()


def build(
    entries: list[dict[str, Any]],
    selection: dict[str, Any],
    wordlist_payload: dict[str, Any],
) -> dict[str, Any]:
    ai_payload = load_ai_enrichment()
    ai_items = ai_payload.get("items") or {}
    # Keys classified as having no transparent modern decomposition are kept
    # separately in the manifest.  The app renders a local "whole word" badge
    # for these; no model-written filler text is stored in the dictionary.
    no_decomposition = {
        str(key) for key in (ai_payload.get("no_decomposition_keys") or []) if str(key)
    }
    no_decomposition.update(
        key
        for key, item in ai_items.items()
        if not isinstance(item, dict) or len(clean_ai_parts(item.get("parts"))) == 0
    )
    OUTPUT_DB.parent.mkdir(parents=True, exist_ok=True)
    tmp_db = OUTPUT_DB.with_suffix(".sqlite.tmp")
    if tmp_db.exists():
        tmp_db.unlink()

    con = sqlite3.connect(tmp_db)
    con.execute("PRAGMA foreign_keys = ON")
    con.executescript(SCHEMA)

    part_sources: Counter[str] = Counter()
    total_links = 0
    ai_parts_used = 0
    whole_word_used = 0
    dict_parts_used = 0
    pending_parts_used = 0
    wordlist_definition_used = 0
    covered_lexemes = 0
    missing_ai: list[str] = []
    core_keys = wordlist_payload["core_keys"]

    for entry in entries:
        key = entry["key"]
        if entry.get("definition_cn_source") == "wordlist":
            wordlist_definition_used += 1
        ai = ai_items.get(key)
        if not isinstance(ai, dict):
            ai = {}
        ai_parts = clean_ai_parts(ai.get("parts"))
        analysis = str(ai.get("analysis") or "").strip()[:240]
        dict_parts = [
            {**part, "source": "dict", "reviewed": 0}
            for part in entry.get("parts") or []
        ]
        if dict_parts:
            # Dictionary surface analysis always wins; AI only fills gaps.
            parts: list[dict[str, Any]] = dict_parts
            parts_note = None
            parts_note_source = None
            dict_parts_used += 1
            parts_status = "dict"
        elif ai_parts:
            parts = [
                {**part, "source": "ai", "reviewed": 0}
                for part in ai_parts
            ]
            parts_note = analysis or None
            parts_note_source = "ai" if parts_note else None
            ai_parts_used += 1
            parts_status = "ai"
        elif key in no_decomposition or key in ai_items:
            parts = []
            parts_note = None
            parts_note_source = None
            whole_word_used += 1
            parts_status = "whole"
        else:
            # The original core words must stay fully classified.  Words that
            # enter through an external scope have not been through the AI
            # modern-parts check; keep that state explicit instead of calling
            # them "whole words".
            if key in core_keys:
                missing_ai.append(key)
            parts_status = "pending"
            pending_parts_used += 1
            parts = []
            parts_note = None
            parts_note_source = None
        if parts_status != "pending":
            covered_lexemes += 1

        con.execute(
            """
            INSERT INTO lexeme (
              key, word, pos, ety_num, phonetic, definition_en, definition_cn,
              definition_cn_full, definition_cn_source, examples_json, frequency,
              source_list, etymology_note, etymology_note_source, parts_note,
              parts_note_source, parts_status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                key,
                entry["word"],
                entry["pos"],
                entry["ety_num"],
                entry["phonetic"],
                entry["definition_en"],
                entry["definition_cn"],
                entry.get("definition_cn_full") or entry["definition_cn"],
                entry.get("definition_cn_source") or "ecdict",
                json.dumps(entry["examples"], ensure_ascii=False),
                entry["frequency"],
                entry["source_list"],
                entry.get("etymology_note") or None,
                "dict" if entry.get("etymology_note") else None,
                parts_note,
                parts_note_source,
                parts_status,
            ),
        )
        for seq, link in enumerate(entry["chain"], start=1):
            con.execute(
                """
                INSERT INTO etymology_link
                  (lexeme_key, rel_type, lang, form, gloss, seq, source)
                VALUES (?, ?, ?, ?, ?, ?, 'dict')
                """,
                (
                    key,
                    link["rel_type"],
                    link["lang"],
                    link.get("form") or "",
                    link.get("gloss") or "",
                    seq,
                ),
            )
            total_links += 1
        for seq, part in enumerate(parts, start=1):
            con.execute(
                """
                INSERT INTO word_part
                  (lexeme_key, part, kind, meaning, source, reviewed, seq)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    key,
                    part["part"],
                    part["kind"],
                    part.get("meaning") or "",
                    part["source"],
                    int(part.get("reviewed") or 0),
                    seq,
                ),
            )
            part_sources[part["source"]] += 1
            if part["kind"] in {"root", "base"}:
                normalized = root_key(part["part"])
                if normalized:
                    con.execute(
                        "INSERT OR IGNORE INTO root_index (part, lexeme_key) VALUES (?, ?)",
                        (normalized, key),
                    )
    built_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    if missing_ai:
        sample = ", ".join(missing_ai[:8])
        raise RuntimeError(
            f"AI modern-parts data is incomplete for {len(missing_ai)} words "
            f"(no dictionary parts and no AI result): {sample}"
        )
    if covered_lexemes != len(entries):
        if covered_lexemes + pending_parts_used != len(entries):
            raise RuntimeError(
                f"modern word-part coverage is inconsistent: {covered_lexemes} classified + "
                f"{pending_parts_used} pending / {len(entries)}"
            )

    for wordlist in wordlist_payload["wordlists"]:
        meta = wordlist["meta"]
        con.execute(
            """
            INSERT INTO wordlist (
              id, label, title, sort_order, kind, source_name, source_url,
              source_license, source_license_url, source_file, source_sha256,
              source_note, imported_at, row_count, lookup_count, member_count,
              excluded_count, unmatched_count
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                meta["id"],
                meta["label"],
                meta["title"],
                meta["sort_order"],
                meta["kind"],
                meta["source_name"],
                meta["source_url"],
                meta["source_license"],
                meta["source_license_url"],
                meta["source_file"],
                meta["source_sha256"],
                meta["source_note"],
                built_at if meta["kind"] == "external-list" else None,
                meta["row_count"],
                meta["lookup_count"],
                meta["member_count"],
                meta["excluded_count"],
                meta["unmatched_count"],
            ),
        )
        con.executemany(
            """
            INSERT INTO wordlist_entry (
              wordlist_id, seq, raw_word, lookup_word, source_group, match_type,
              lexeme_key, note
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    row["wordlist_id"],
                    row["seq"],
                    row["raw_word"],
                    row["lookup_word"],
                    row["source_group"],
                    row["match_type"],
                    row["lexeme_key"],
                    row["note"],
                )
                for row in wordlist["entries"]
            ],
        )
        con.executemany(
            "INSERT INTO wordlist_member (wordlist_id, lexeme_key) VALUES (?, ?)",
            [(meta["id"], key) for key in wordlist["member_keys"]],
        )
        stored_count = con.execute(
            "SELECT count(*) FROM wordlist_member WHERE wordlist_id = ?", (meta["id"],)
        ).fetchone()[0]
        if stored_count != meta["member_count"]:
            raise RuntimeError(
                f"word-list membership mismatch for {meta['id']}: "
                f"stored {stored_count}, declared {meta['member_count']}"
            )
    meta = {
        "schema_version": str(DICT_SCHEMA_VERSION),
        "data_version": DATA_VERSION,
        "app_version": APP_VERSION,
        "built_at": built_at,
        "lexeme_count": str(len(entries)),
        "core_lexeme_count": str(len(core_keys)),
        "wordlist_added_lexemes": str(len(entries) - len(core_keys)),
        "selection": json.dumps(selection["rank_window"], ensure_ascii=False),
        "attribution": json.dumps(ATTRIBUTION, ensure_ascii=False),
        "ai_enrichment": json.dumps(
            {
                "model": ai_payload.get("model"),
                "prompt_version": ai_payload.get("prompt_version"),
                "ai_parts_lexemes": ai_parts_used,
                "whole_word_lexemes": whole_word_used,
                "dict_parts_lexemes": dict_parts_used,
                "covered_lexemes": covered_lexemes,
                "pending_parts_lexemes": pending_parts_used,
                "wordlist_definition_lexemes": wordlist_definition_used,
                "total_lexemes": len(entries),
                "file_present": AI_ENRICHMENT.exists(),
                "note": "现代构词拆解优先使用词典原文；词典没有时，仅在 AI 能给出可靠结构拆解时采用 AI 结果并标注“AI 生成”，核心词中未得到结构拆解的结果由应用直接标注为“整体词”。通过外部词表新增但尚未做 AI 检查的词标为“待补充”，不冒充整体词。不保存 AI 生成的泛泛说明；AI 内容不进入历史词源链。",
            },
            ensure_ascii=False,
        ),
    }
    con.executemany("INSERT INTO dict_meta (key, value) VALUES (?, ?)", meta.items())
    con.execute(f"PRAGMA user_version = {DICT_SCHEMA_VERSION}")
    con.commit()
    # A quick consistency scan before publishing the file.
    assert con.execute("PRAGMA quick_check").fetchone()[0] == "ok"
    con.execute("VACUUM")
    con.close()
    os.replace(tmp_db, OUTPUT_DB)

    summary = {
        "lexemes": len(entries),
        "links": total_links,
        "words_with_links": sum(1 for e in entries if e["chain"]),
        "words_with_note": sum(1 for e in entries if e.get("etymology_note")),
        "word_parts": sum(part_sources.values()),
        "part_sources": dict(part_sources),
        "ai_parts_lexemes": ai_parts_used,
        "whole_word_lexemes": whole_word_used,
        "dict_parts_lexemes": dict_parts_used,
        "covered_lexemes": covered_lexemes,
        "pending_parts_lexemes": pending_parts_used,
        "wordlist_definition_lexemes": wordlist_definition_used,
        "db_bytes": OUTPUT_DB.stat().st_size,
    }
    return summary


def main() -> None:
    core_entries, selection = select_words()
    if len(core_entries) != SELECT_COUNT:
        raise RuntimeError(f"Expected {SELECT_COUNT} selected core words, got {len(core_entries)}")
    wordlist_payload = build_wordlist_index(core_entries)
    entries = core_entries + wordlist_payload["new_entries"]
    selection["wordlists"] = [item["meta"] for item in wordlist_payload["wordlists"]]
    selection["dictionary"]["expanded_word_count"] = len(entries)
    write_selection(core_entries, selection)
    summary = build(entries, selection, wordlist_payload)
    print("[build] " + json.dumps(summary, ensure_ascii=False))
    print(f"[build] wrote {OUTPUT_DB} ({summary['db_bytes'] / 1024:.1f} KB)")
    build_runtime_assets()


if __name__ == "__main__":
    main()
