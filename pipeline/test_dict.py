"""Data tests for the generated core + word-list dictionary.

Run with:
    python pipeline/test_dict.py
"""

from __future__ import annotations

import json
import re
import sqlite3
import sys
from collections import Counter
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
DICT_DB = ROOT / "app" / "data" / "dict.sqlite"
SELECTION = ROOT / "data" / "selection.json"
AI_ENRICHMENT = ROOT / "pipeline" / "data" / "ai_enrichment.json"
KAIKKI_CACHE = ROOT / ".pipeline-cache" / "kaikki_records.jsonl"
WORDLIST_KAIKKI_CACHE = ROOT / ".pipeline-cache" / "kaikki_wordlist_records.jsonl"
EXPECTED_CORE_WORDS = 8000
EXPECTED_WORDLIST_ADDED = 4085
EXPECTED_WORDS = 12085
EXAM_TAGS = ("cet4", "cet6", "ielts", "toefl", "gre", "gk", "ky")


def normalize_lookup_word(value: str) -> str:
    import unicodedata

    text = unicodedata.normalize("NFKD", str(value or "")).strip().casefold()
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    return text.replace("’", "'").replace("‘", "'").replace("–", "-").replace("—", "-")


def check(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def main() -> None:
    check(DICT_DB.exists(), f"missing dictionary database: {DICT_DB}")
    check(SELECTION.exists(), f"missing selection provenance: {SELECTION}")
    con = sqlite3.connect(f"file:{DICT_DB}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    cur = con.cursor()

    # 1. Integrity and schema
    check(cur.execute("PRAGMA quick_check").fetchone()[0] == "ok", "SQLite quick_check failed")
    tables = {row[0] for row in cur.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    for table in (
        "dict_meta",
        "lexeme",
        "etymology_link",
        "word_part",
        "root_index",
        "wordlist",
        "wordlist_entry",
        "wordlist_member",
    ):
        check(table in tables, f"missing table {table}")
    check(cur.execute("PRAGMA foreign_key_check").fetchall() == [], "foreign key violation in dict.sqlite")
    print("[ok] SQLite integrity, schema & foreign keys")

    # 2. Final-product model: no experiment columns, no bundled memory hooks.
    columns = {row[1] for row in cur.execute("PRAGMA table_info(lexeme)")}
    required_columns = {
        "parts_note",
        "parts_note_source",
        "parts_status",
        "definition_cn_source",
    }
    check(required_columns <= columns, f"missing lexeme columns: {sorted(required_columns - columns)}")
    forbidden_columns = {
        "experiment_group",
        "experiment_pair",
        "memory_hook",
        "memory_hook_source",
    }
    check(not (columns & forbidden_columns), f"retired columns still present: {sorted(columns & forbidden_columns)}")
    print("[ok] final-product lexeme schema (no experiment groups, no bundled memory hooks)")

    selection = json.loads(SELECTION.read_text(encoding="utf-8"))
    sel_words = selection["words"]
    core_keys = {item["key"] for item in sel_words}
    check(len(core_keys) == EXPECTED_CORE_WORDS, "selection core word count is stale")

    # 3. Core 8,000 + complete word-list additions, with stable text keys.
    lexemes = cur.execute("SELECT * FROM lexeme").fetchall()
    check(len(lexemes) == EXPECTED_WORDS, f"expected {EXPECTED_WORDS} lexemes, got {len(lexemes)}")
    keys = [row["key"] for row in lexemes]
    check(len(set(keys)) == EXPECTED_WORDS, "lexeme keys are not unique")
    check(core_keys <= set(keys), "core selection contains keys absent from dict.sqlite")
    check(len(set(keys) - core_keys) == EXPECTED_WORDLIST_ADDED, "word-list addition count changed")
    key_pattern = re.compile(r"^[^:]+:[a-z][a-z0-9_]*:[1-9]\d*$")
    for row in lexemes:
        check(bool(key_pattern.match(row["key"])), f"bad lexeme key: {row['key']}")
        check(row["key"] == f"{row['word']}:{row['pos']}:{row['ety_num']}", f"unstable key: {row['key']}")
        check(bool(row["word"]) and ":" not in row["word"], f"bad word spelling: {row['word']}")
        check(bool(row["definition_cn"]), f"{row['key']} has no Chinese definition")
        if row["key"] in core_keys:
            check(bool(row["phonetic"]), f"{row['key']} has no phonetic")
            check(bool(row["definition_en"]), f"{row['key']} has no English definition")
    print(
        f"[ok] {EXPECTED_WORDS} unique lexemes: {EXPECTED_CORE_WORDS} core + "
        f"{EXPECTED_WORDLIST_ADDED} word-list additions"
    )

    # 4. Every link is dictionary-sourced; core words retain their >=2-link bar.
    rel_types = {"inherited", "borrowed", "derived"}
    unknown_langs = set()
    for row in lexemes:
        links = cur.execute(
            "SELECT * FROM etymology_link WHERE lexeme_key = ? ORDER BY seq", (row["key"],)
        ).fetchall()
        if row["key"] in core_keys:
            check(len(links) >= 2, f"{row['key']} has fewer than 2 etymology links")
        check([int(link["seq"]) for link in links] == list(range(1, len(links) + 1)), f"{row['key']} seq not contiguous")
        for link in links:
            check(link["rel_type"] in rel_types, f"{row['key']} has invalid relation {link['rel_type']}")
            check(link["source"] == "dict", f"{row['key']} chain contains non-dictionary source")
            if not re.search(r"[\u4e00-\u9fff]", link["lang"]):
                unknown_langs.add(link["lang"])
    if unknown_langs:
        print(f"[info] {len(unknown_langs)} rare language codes are preserved verbatim (outside the common-name map)")
    print("[ok] every etymology link is dictionary-sourced; all core words retain >=2 links")

    # 5. Examples come from kaikki, never fabricated or taken from ECDICT
    records_by_word: dict[str, set[str]] = {}
    for cache_path in (KAIKKI_CACHE, WORDLIST_KAIKKI_CACHE):
        if not cache_path.exists():
            continue
        with cache_path.open("r", encoding="utf-8") as handle:
            for line in handle:
                record = json.loads(line)
                lookup = normalize_lookup_word(record["word"])
                bucket = records_by_word.setdefault(lookup, set())
                for sense in record.get("senses") or []:
                    for example in sense.get("examples") or []:
                        text = " ".join(str(example.get("text") or "").split())
                        bucket.add(text)
    example_count = 0
    for row in lexemes:
        examples = json.loads(row["examples_json"])
        minimum = 1 if row["key"] in core_keys else 0
        check(
            isinstance(examples, list) and minimum <= len(examples) <= 3,
            f"{row['key']} must have {minimum}-3 examples",
        )
        check(len(set(examples)) == len(examples), f"{row['key']} has duplicate examples")
        for example in examples:
            check(isinstance(example, str) and 14 <= len(example) <= 240, f"{row['key']} example length out of range")
            if records_by_word:
                check(
                    " ".join(example.split())
                    in records_by_word.get(normalize_lookup_word(row["word"]), set()),
                    f"{row['key']} example not found in kaikki source: {example[:60]}",
                )
            example_count += 1
    print(f"[ok] {example_count} examples across {EXPECTED_WORDS} lexemes; kaikki provenance checked")

    # 6. Modern decomposition: dictionary surface analysis wins; otherwise AI
    #    supplies a decomposition only when it can offer transparent modern
    #    parts.  Words without one are labelled "整体词" by the app itself; no
    #    model-written filler is stored.
    valid_kinds = {"prefix", "root", "suffix", "base"}
    valid_sources = {"dict", "manual", "ai"}
    part_count = 0
    dict_parts_lexemes = 0
    ai_parts_lexemes = 0
    whole_word_lexemes = 0
    pending_parts_lexemes = 0
    for row in lexemes:
        parts = cur.execute(
            "SELECT * FROM word_part WHERE lexeme_key = ? ORDER BY seq", (row["key"],)
        ).fetchall()
        if parts:
            check(len(parts) >= 2, f"{row['key']} has a degenerate one-part analysis")
        for part in parts:
            check(part["kind"] in valid_kinds, f"{row['key']} invalid part kind {part['kind']}")
            check(part["source"] in valid_sources, f"{row['key']} invalid part source {part['source']}")
            check(part["reviewed"] in (0, 1), f"{row['key']} invalid reviewed flag")
            check(bool(part["part"].strip()), f"{row['key']} empty word part")
            part_count += 1

        sources = {part["source"] for part in parts}
        note = str(row["parts_note"] or "").strip()
        note_source = row["parts_note_source"]
        status = row["parts_status"]
        is_core = row["key"] in core_keys
        check(status in {"dict", "ai", "whole", "pending"}, f"{row['key']} has invalid parts_status")
        if not is_core:
            check(status in {"dict", "pending"}, f"{row['key']} extension has unsupported parts status {status}")
        if is_core:
            check(status != "pending", f"{row['key']} core word has pending modern-parts status")
        if note:
            check(note_source in valid_sources, f"{row['key']} has a modern-parts note without a source")
        if sources:
            check(len(sources) == 1, f"{row['key']} mixes dictionary and AI parts")
            if sources == {"dict"}:
                check(not note, f"{row['key']} has an AI note despite dictionary parts")
                check(status == "dict", f"{row['key']} dictionary parts have wrong status")
                dict_parts_lexemes += 1
            elif sources == {"ai"}:
                check(note and note_source == "ai", f"{row['key']} AI parts must carry an AI analysis note")
                check(status == "ai", f"{row['key']} AI parts have wrong status")
                ai_parts_lexemes += 1
            else:
                check(False, f"{row['key']} has unsupported part source {sources}")
        else:
            check(not note, f"{row['key']} stores filler text without structural parts")
            check(note_source is None, f"{row['key']} has a parts note source without parts")
            if status == "whole":
                whole_word_lexemes += 1
            elif status == "pending":
                pending_parts_lexemes += 1
            else:
                check(False, f"{row['key']} has {status} status without modern-parts rows")
    check(
        dict_parts_lexemes + ai_parts_lexemes + whole_word_lexemes + pending_parts_lexemes
        == EXPECTED_WORDS,
        "modern decomposition coverage mismatch",
    )
    check(dict_parts_lexemes == 3146, "dictionary-parts count changed unexpectedly")
    check(ai_parts_lexemes == 348, "AI-structure count changed unexpectedly")
    check(whole_word_lexemes == 5699, "whole-word count changed unexpectedly")
    check(pending_parts_lexemes == 2892, "pending modern-parts count changed unexpectedly")
    print(
        f"[ok] {part_count} word-part rows; modern formation metadata covers {EXPECTED_WORDS} words: "
        f"{dict_parts_lexemes} dictionary + {ai_parts_lexemes} AI structure + "
        f"{whole_word_lexemes} local whole-word labels + {pending_parts_lexemes} unchecked additions"
    )

    # 7. Root index points to existing root/base parts (normalised)
    root_rows = cur.execute("SELECT * FROM root_index").fetchall()
    for row in root_rows:
        check(row["lexeme_key"] in set(keys), f"root_index references unknown lexeme {row['lexeme_key']}")
        source_parts = cur.execute(
            "SELECT part, kind FROM word_part WHERE lexeme_key = ?", (row["lexeme_key"],)
        ).fetchall()
        normalized = {
            p["part"].strip().strip("-").casefold()
            for p in source_parts
            if p["kind"] in {"root", "base"}
        }
        check(row["part"] in normalized, f"root_index row {row['part']} has no matching root part")
    print(f"[ok] root_index has {len(root_rows)} valid rows")

    # 8. Every selectable scope is now an imported word list.  Keep all raw
    #    rows for provenance, while the member table is the scope authority.
    wordlists = {row["id"]: row for row in cur.execute("SELECT * FROM wordlist").fetchall()}
    expected_specs = {
        "cet4": (7508, 4544, 4544, 0, "四级.jsonl"),
        "cet6": (5651, 3991, 3991, 0, "六级.jsonl"),
        "ielts": (7002, 5275, 5275, 0, "雅思.jsonl"),
        "kaoyan": (9602, 5046, 5045, 1, "考研.jsonl"),
    }
    expected_counts = {list_id: spec[2] for list_id, spec in expected_specs.items()}
    check(set(wordlists) == set(expected_counts), "word-list scope ids differ from expectations")
    member_keys_by_list: dict[str, set[str]] = {}
    for list_id, spec in expected_specs.items():
        meta_row = wordlists[list_id]
        check(meta_row["kind"] == "external-list", f"{list_id} is not an imported list")
        check(
            (
                meta_row["row_count"],
                meta_row["lookup_count"],
                meta_row["member_count"],
                meta_row["excluded_count"],
                meta_row["unmatched_count"],
            )
            == (spec[0], spec[1], spec[2], spec[3], 0),
            f"{list_id} coverage counts are stale",
        )
        check(
            meta_row["source_license"] == "BSD-3-Clause"
            and meta_row["source_url"] == "https://github.com/KyleBing/english-vocabulary",
            f"{list_id} source license/URL is missing",
        )
        check(len(str(meta_row["source_sha256"] or "")) == 64, f"{list_id} source checksum is missing")
        check(
            meta_row["source_file"]
            == f"english-vocabulary-master/full_line_jsonl/full/正序/{spec[4]}",
            f"{list_id} source file provenance is stale",
        )
        check(meta_row["imported_at"] is not None, f"{list_id} import timestamp is missing")

        rows = cur.execute(
            "SELECT lexeme_key FROM wordlist_member WHERE wordlist_id = ?", (list_id,)
        ).fetchall()
        member_keys = {row["lexeme_key"] for row in rows}
        check(len(member_keys) == len(rows), f"{list_id} has duplicate membership rows")
        check(member_keys <= set(keys), f"{list_id} has a membership row without a lexeme")
        check(len(member_keys) == spec[2], f"{list_id} membership count changed")
        member_keys_by_list[list_id] = member_keys

        entry_rows = cur.execute(
            "SELECT raw_word, lookup_word, source_group, match_type, lexeme_key "
            "FROM wordlist_entry WHERE wordlist_id = ? ORDER BY seq",
            (list_id,),
        ).fetchall()
        check(len(entry_rows) == spec[0], f"{list_id} source entries are not fully preserved")
        check(
            len({row["lookup_word"] for row in entry_rows}) == spec[1],
            f"{list_id} lookup count is stale",
        )
        check(all(row["source_group"] for row in entry_rows), f"{list_id} sub-book provenance is missing")
        excluded_rows = [row for row in entry_rows if row["match_type"] == "excluded"]
        check(len(excluded_rows) == spec[3], f"{list_id} excluded-row count changed")
        for row in entry_rows:
            if row["match_type"] == "excluded":
                check(row["lexeme_key"] is None, f"{list_id} excluded entry resolved to a lexeme")
            else:
                check(row["lexeme_key"] in set(keys), f"{list_id} entry does not resolve: {row['raw_word']}")
        check(
            {row["lexeme_key"] for row in entry_rows if row["match_type"] != "excluded"}
            == member_keys,
            f"{list_id} entry mappings and membership disagree",
        )

    excluded_rows = cur.execute(
        "SELECT raw_word, lexeme_key FROM wordlist_entry "
        "WHERE wordlist_id = 'kaoyan' AND match_type = 'excluded'"
    ).fetchall()
    check(len(excluded_rows) == 1 and excluded_rows[0]["raw_word"] == "a.", "Kaoyan exclusion changed")
    check(
        cur.execute("SELECT count(*) FROM lexeme WHERE word = 'a.'").fetchone()[0] == 0,
        "the excluded a. entry leaked into the dictionary",
    )
    check(
        cur.execute(
            "SELECT lexeme_key FROM wordlist_entry WHERE wordlist_id = 'kaoyan' "
            "AND raw_word = 'resumé'"
        ).fetchone()["lexeme_key"]
        == "resume:v:1",
        "accent-normalised resumé alias is not mapped to resume",
    )
    check(
        cur.execute(
            "SELECT lexeme_key FROM wordlist_entry WHERE wordlist_id = 'kaoyan' "
            "AND raw_word = 'vs.'"
        ).fetchone()["lexeme_key"]
        == "vs.:prep:1",
        "vs. alias is not mapped to a usable card",
    )

    # IELTS keeps its multi-word entries.  One phrase has no independent
    # ECDICT/kaikki record, so its Chinese gloss comes from the list source and
    # must be labelled as such.
    phrase = cur.execute(
        "SELECT key, definition_cn, definition_cn_source, definition_en, examples_json, "
        "phonetic, parts_status FROM lexeme WHERE key = 'a calculated crime:phrase:1'"
    ).fetchone()
    check(phrase is not None, "source-only IELTS phrase is missing")
    check(
        phrase["definition_cn"] == "有预谋的犯罪"
        and phrase["definition_cn_source"] == "wordlist"
        and phrase["definition_en"] == ""
        and phrase["examples_json"] == "[]"
        and phrase["phonetic"] == ""
        and phrase["parts_status"] == "pending",
        "source-only IELTS phrase content is wrong",
    )
    check(
        cur.execute(
            "SELECT group_concat(wordlist_id) FROM wordlist_member WHERE lexeme_key = ?",
            (phrase["key"],),
        ).fetchone()[0]
        == "ielts",
        "source-only IELTS phrase leaked into another scope",
    )
    check(
        cur.execute(
            "SELECT count(*) FROM lexeme WHERE definition_cn_source = 'wordlist'"
        ).fetchone()[0]
        == 1,
        "unexpected word-list-sourced Chinese definition count",
    )
    phrase_keys = {
        row["key"] for row in cur.execute("SELECT key FROM lexeme WHERE instr(word, ' ') > 0")
    }
    check(len(phrase_keys) == 20, "IELTS multi-word phrase count changed")
    check(phrase_keys <= member_keys_by_list["ielts"], "an IELTS phrase is missing from its scope")
    check("a calculated crime:phrase:1" in member_keys_by_list["ielts"], "source-only phrase is not in IELTS")
    check("Christian:n:1" in member_keys_by_list["cet4"], "full CET4 list is incomplete")
    check("appear:v:1" in member_keys_by_list["ielts"], "full IELTS list is incomplete")

    added_keys = set(keys) - core_keys
    union_members = set().union(*member_keys_by_list.values())
    check(added_keys <= union_members, "an added word is missing from every scope")
    for key in ("core:n:1", "June:name:1", "vs.:prep:1"):
        row = cur.execute("SELECT parts_status FROM lexeme WHERE key = ?", (key,)).fetchone()
        check(row is not None and row["parts_status"] == "pending", f"{key} pending-content state is wrong")
    print(
        "[ok] word-list index: CET4 4,544 / CET6 3,991 / IELTS 5,275 / Kaoyan 5,045; "
        "20 IELTS phrases and one source-labelled phrase verified"
    )

    # 9. Metadata & provenance
    meta = {row["key"]: row["value"] for row in cur.execute("SELECT key, value FROM dict_meta")}
    for key in ("schema_version", "data_version", "built_at", "attribution", "ai_enrichment", "selection"):
        check(key in meta, f"dict_meta missing {key}")
    check("experiment" not in meta, "retired experiment metadata is still present")
    check(meta["schema_version"] == "4", "unexpected dict schema version")
    check(meta["data_version"] == "exam-index-v2", "unexpected dictionary data version")
    check(meta["app_version"] == "0.7.0", "unexpected dictionary app version")
    check(meta["lexeme_count"] == str(EXPECTED_WORDS), "lexeme_count metadata is stale")
    check(meta["core_lexeme_count"] == str(EXPECTED_CORE_WORDS), "core_lexeme_count metadata is stale")
    check(
        meta["wordlist_added_lexemes"] == str(EXPECTED_WORDLIST_ADDED),
        "wordlist_added_lexemes metadata is stale",
    )
    attribution = json.loads(meta["attribution"])
    check(attribution["kaikki"]["license"] == "CC BY-SA 4.0", "kaikki attribution/license missing")
    check("ecdict" in attribution, "ECDICT attribution missing")
    check(
        attribution["english_vocabulary"]["license"] == "BSD-3-Clause",
        "word-list attribution/license missing",
    )
    ai_meta = json.loads(meta["ai_enrichment"])
    check(ai_meta["file_present"] is True, "AI enrichment file is missing")
    for field, expected in (
        ("dict_parts_lexemes", dict_parts_lexemes),
        ("ai_parts_lexemes", ai_parts_lexemes),
        ("whole_word_lexemes", whole_word_lexemes),
        ("covered_lexemes", dict_parts_lexemes + ai_parts_lexemes + whole_word_lexemes),
        ("pending_parts_lexemes", pending_parts_lexemes),
        (
            "wordlist_definition_lexemes",
            cur.execute(
                "SELECT count(*) FROM lexeme WHERE definition_cn_source = 'wordlist'"
            ).fetchone()[0],
        ),
        ("total_lexemes", EXPECTED_WORDS),
    ):
        check(ai_meta.get(field) == expected, f"dict_meta ai_enrichment.{field} is stale")
    check(ai_meta.get("model") and ai_meta.get("prompt_version") != "p1", "AI provenance is incomplete")

    # The AI manifest keeps only usable structural decompositions.  The 5,699
    # words judged not to have one are a key list, not AI-written explanations.
    check(AI_ENRICHMENT.exists(), f"missing AI enrichment cache: {AI_ENRICHMENT}")
    ai_payload = json.loads(AI_ENRICHMENT.read_text(encoding="utf-8-sig"))
    ai_items = ai_payload.get("items")
    check(isinstance(ai_items, dict), "AI enrichment items must be an object")
    no_decomposition_keys = {
        str(key) for key in (ai_payload.get("no_decomposition_keys") or []) if str(key)
    }
    # Backward-compatible classification for a cache from the previous p2
    # format that still included analysis-only items: ignore their text, but
    # count them as no-decomposition keys.
    no_decomposition_keys.update(
        key for key, item in ai_items.items() if not (isinstance(item, dict) and item.get("parts"))
    )
    structured_keys = {
        key for key, item in ai_items.items() if isinstance(item, dict) and item.get("parts")
    }
    expected_core_gaps = {
        row["key"]
        for row in lexemes
        if row["key"] in core_keys
        and not cur.execute(
            "SELECT 1 FROM word_part WHERE lexeme_key = ? AND source = 'dict' LIMIT 1",
            (row["key"],),
        ).fetchone()
    }
    check(len(expected_core_gaps) == 6047, "core gap count changed")
    check(set(ai_items) <= expected_core_gaps, "AI manifest contains a word that has dictionary parts")
    check(no_decomposition_keys <= expected_core_gaps, "whole-word cache contains a word with dictionary parts")
    check(
        structured_keys | no_decomposition_keys == expected_core_gaps,
        "AI manifest must classify every core word lacking dictionary parts",
    )
    check(not (structured_keys & no_decomposition_keys), "AI manifest item appears in both classifications")
    check(
        len(structured_keys) == ai_meta.get("ai_parts_lexemes"),
        "AI structure count differs from the manifest",
    )
    check(
        len(no_decomposition_keys) == ai_meta.get("whole_word_lexemes"),
        "whole-word count differs from the manifest",
    )
    check(
        len(ai_items) == len(structured_keys),
        "AI manifest must not store analysis-only filler entries",
    )
    for key, item in ai_items.items():
        check(isinstance(item, dict), f"AI item {key} is not an object")
        check(bool(str(item.get("analysis") or "").strip()), f"AI item {key} has no analysis")
        check("memory_hook" not in item, f"AI item {key} still contains a retired memory_hook")
        raw_parts = item.get("parts")
        check(isinstance(raw_parts, list), f"AI item {key} parts must be a list")
        check(len(raw_parts) >= 2, f"AI item {key} has a degenerate single-part analysis")

    check("experiment" not in selection and "pairs" not in selection, "selection still contains experiment data")
    check(len(sel_words) == EXPECTED_CORE_WORDS, "selection.json core word count is stale")
    check(set(w["key"] for w in sel_words) == core_keys, "selection.json core keys differ from the core rows")
    check(core_keys <= set(keys), "core selection keys are missing from the expanded dictionary")
    for item in sel_words:
        check("group" not in item and "pair_id" not in item, "selection word still carries experiment fields")
    check(
        selection["dictionary"]["word_count"] == EXPECTED_CORE_WORDS,
        "selection core dictionary word count is stale",
    )
    check(
        selection["dictionary"]["expanded_word_count"] == EXPECTED_WORDS,
        "selection expanded dictionary word count is stale",
    )
    selection_lists = {item["id"]: item for item in selection.get("wordlists", [])}
    check(set(selection_lists) == set(expected_counts), "selection word-list metadata is incomplete")
    for list_id, expected_count in expected_counts.items():
        check(
            selection_lists[list_id]["member_count"] == expected_count,
            f"selection metadata count for {list_id} is stale",
        )
    tag_counts = {tag: 0 for tag in EXAM_TAGS}
    for row in lexemes:
        if row["key"] not in core_keys:
            continue
        tags = set(str(row["source_list"] or "").split())
        for tag in EXAM_TAGS:
            if tag in tags:
                tag_counts[tag] += 1
    check(
        selection["dictionary"]["exam_tag_counts"] == tag_counts,
        "selection exam tag counts differ from dict.sqlite",
    )
    print("[ok] metadata, sources, license, AI manifest and selection provenance are consistent")
    con.close()

    print("\nALL DATA TESTS PASSED")


if __name__ == "__main__":
    try:
        main()
    except AssertionError as error:
        print(f"\nDATA TEST FAILED: {error}", file=sys.stderr)
        sys.exit(1)
