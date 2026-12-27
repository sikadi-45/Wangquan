"""Word-list scope index on top of the shared dictionary.

External word lists (currently the complete Kaoyan list) are membership
rosters, not knowledge sources.  The product dictionary remains the single
owner of definitions, etymology, examples and FSRS keys.  Every imported list
is normalised to a lookup spelling and resolved to existing lexemes first; only
then are missing words added from ECDICT / kaikki with the content that is
actually available.

The generated tables are:
    wordlist          one row per selectable scope, with provenance and counts
    wordlist_entry    every imported source row, including duplicates/exclusions
    wordlist_member   the authoritative many-to-many scope membership

All four selectable subject scopes (CET4, CET6, IELTS, Kaoyan) are imported
lists in the manifest.  The original eight thousand selected words remain the
core knowledge/AI-enrichment tier; they are not copied per scope.
"""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

from etymology import _exclusions_for, _semantic_overlap, _tokens, analyze_record
from sources import CACHE_DIR, ECDICT_DB, KAIKKI_CACHE, POS_LONG_TO_SHORT, normalize_pos

ROOT = Path(__file__).resolve().parent.parent
WORDLIST_INDEX = ROOT / "data" / "wordlists" / "index.json"
WORDLIST_KAIKKI_CACHE = CACHE_DIR / "kaikki_wordlist_records.jsonl"

_LINE_PREFIX = re.compile(r"^\s*([a-z]+)\.\s*(.*)$", re.IGNORECASE)
_EXTRA_POS = {
    "pl": "n",
    "int": "intj",
    "interj": "intj",
    "det": "det",
    "article": "art",
    "proper": "prop",
    "abbr": "abbr",
}


def normalize_lookup_word(value: Any) -> str:
    """Canonical spelling for membership lookup, never a lemma/stem.

    Case and combining accents are ignored for matching (``resumé`` belongs to
    ``resume``), but case-sensitive ECDICT spellings are never rewritten.
    Punctuation is significant: ``a.``, ``vs.`` and ``x-ray`` stay distinct
    from ``a``, ``vs`` and ``xray``.
    """
    text = unicodedata.normalize("NFKD", str(value or "")).strip().casefold()
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    text = text.replace("’", "'").replace("‘", "'").replace("–", "-").replace("—", "-")
    return re.sub(r"\s+", " ", text).strip()


def load_wordlist_manifest(path: Path = WORDLIST_INDEX) -> dict[str, Any]:
    if not path.exists():
        raise FileNotFoundError(f"word-list manifest not found: {path}")
    payload = json.loads(path.read_text(encoding="utf-8-sig"))
    if payload.get("version") != 1 or not isinstance(payload.get("lists"), list):
        raise ValueError("word-list manifest must be version 1 with a lists array")
    seen: set[str] = set()
    reserved = {"all"}
    for item in payload["lists"]:
        list_id = str(item.get("id") or "")
        if not re.fullmatch(r"[a-z][a-z0-9_-]*", list_id):
            raise ValueError(f"invalid word-list id: {list_id!r}")
        if list_id in reserved or list_id in seen:
            raise ValueError(f"word-list id is reserved or duplicated: {list_id}")
        seen.add(list_id)
        if not item.get("label") or not item.get("title") or not item.get("source_file"):
            raise ValueError(f"word list {list_id} is missing label/title/source_file")
    return payload


def _read_source_file(item: dict[str, Any]) -> list[dict[str, Any]]:
    source_path = ROOT / str(item["source_file"])
    if not source_path.exists():
        raise FileNotFoundError(f"word-list source not found: {source_path}")
    expected_sha = str(item.get("source_sha256") or "").strip().lower()
    actual_sha = hashlib.sha256(source_path.read_bytes()).hexdigest()
    if expected_sha and actual_sha != expected_sha:
        raise ValueError(
            f"word-list source changed unexpectedly: {source_path} "
            f"(expected {expected_sha}, got {actual_sha})"
        )
    source_format = item.get("source_format") or "jsonl-headWord"
    rows: list[dict[str, Any]] = []
    if source_format == "jsonl-headWord":
        group_field = item.get("source_group_field") or "bookId"
        with source_path.open("r", encoding="utf-8-sig") as handle:
            for seq, line in enumerate(handle, start=1):
                if not line.strip():
                    continue
                record = json.loads(line)
                raw_word = record.get("headWord")
                if not isinstance(raw_word, str) or not raw_word.strip():
                    raise ValueError(f"missing headWord in {source_path} line {seq}")
                rows.append(
                    {
                        "seq": len(rows) + 1,
                        "raw_word": raw_word.strip(),
                        "lookup_word": normalize_lookup_word(raw_word),
                        "source_group": str(record.get(group_field) or ""),
                    }
                )
    else:
        raise ValueError(f"unsupported word-list source format: {source_format}")
    return rows


def load_wordlist_sources(path: Path = WORDLIST_INDEX) -> dict[str, Any]:
    manifest = load_wordlist_manifest(path)
    lists: list[dict[str, Any]] = []
    for item in manifest["lists"]:
        rows = _read_source_file(item)
        lists.append({"config": item, "rows": rows})
    return {"manifest": manifest, "lists": lists}


def collect_wordlist_lookups(manifest_payload: dict[str, Any]) -> set[str]:
    targets: set[str] = set()
    for item in manifest_payload["lists"]:
        excluded = set((item.get("exclusions") or {}).keys())
        for row in item["rows"]:
            lookup = row["lookup_word"]
            if lookup and lookup not in excluded:
                targets.add(lookup)
    return targets


def load_records_for_lookups(lookups: set[str]) -> dict[str, list[dict[str, Any]]]:
    """Load kaikki records for the requested normalised spellings.

    The extra cache is produced by ``extract_wordlist_kaikki.py``.  It is kept
    separate from the candidate cache so adding a word list cannot perturb the
    original 8,000-word selection.
    """
    records: dict[str, list[dict[str, Any]]] = defaultdict(list)
    if not lookups:
        return records
    for path in (KAIKKI_CACHE, WORDLIST_KAIKKI_CACHE):
        if not path.exists():
            if path == WORDLIST_KAIKKI_CACHE:
                continue
            raise FileNotFoundError(f"kaikki cache not found: {path}")
        with path.open("r", encoding="utf-8") as handle:
            for line in handle:
                if not line.strip():
                    continue
                record = json.loads(line)
                lookup = normalize_lookup_word(record.get("word"))
                if lookup in lookups:
                    records[lookup].append(record)
    return records


def _ecdict_rows_for_lookups(
    lookups: set[str], aliases: dict[str, str] | None = None
) -> dict[str, dict[str, Any]]:
    aliases = aliases or {}
    if not lookups:
        return {}
    con = sqlite3.connect(f"file:{ECDICT_DB}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    found: dict[str, dict[str, Any]] = {}
    try:
        for lookup in sorted(lookups):
            query_word = aliases.get(lookup, lookup)
            row = con.execute(
                "SELECT word, phonetic, translation, definition, tag, bnc, frq, pos "
                "FROM stardict WHERE word = ? COLLATE NOCASE",
                (query_word,),
            ).fetchone()
            if row is not None:
                found[lookup] = dict(row)
    finally:
        con.close()
    return found


def _to_ecd_row(row: dict[str, Any]) -> dict[str, Any]:
    bnc = int(row.get("bnc") or 0)
    frq = int(row.get("frq") or 0)
    return {
        "word": str(row.get("word") or "").strip(),
        "phonetic": str(row.get("phonetic") or "").strip(),
        "translation": str(row.get("translation") or "").strip(),
        "definition": str(row.get("definition") or "").strip(),
        "tag": str(row.get("tag") or "").strip(),
        "frequency": frq if frq > 0 else bnc + 100000,
    }


def _extended_pos_weights(translation: str) -> dict[str, float]:
    """ECDICT's POS prefixes for the fallback card's non-core parts of speech."""
    weights: dict[str, float] = {}
    lines = (translation or "").splitlines()
    for index, raw_line in enumerate(lines):
        match = _LINE_PREFIX.match(raw_line)
        if not match:
            continue
        token = match.group(1).lower()
        pos = POS_LONG_TO_SHORT.get(token) or _EXTRA_POS.get(token)
        if not pos:
            continue
        body = match.group(2)
        stripped = re.sub(r"\[[^\]]*\]", "", body).strip(" ,，;；")
        terms = [t.strip() for t in re.split(r"[,，;；]", stripped) if t.strip()]
        weight = 0.15 if not stripped else float(max(1, len(terms)))
        if index == 0:
            weight += 1.25
        weights[pos] = weights.get(pos, 0.0) + weight
    return weights


def _entry_score(entry: dict[str, Any]) -> float:
    return (
        entry.get("semantic_overlap", 0) * 30
        + (16 if entry.get("examples") else 0)
        + (10 if entry.get("has_usage_example") else 0)
        + min(len(entry.get("chain") or []), 6) * 3
        + (5 if entry.get("etymology_note") else 0)
        + (8 if entry.get("phonetic") else 0)
        + min(len(entry.get("parts") or []), 3) * 2
        - max(0, int(entry.get("ety_num") or 1) - 1) * 2
    )


def _pos_family(pos: str | None) -> str:
    code = normalize_pos(pos) or "other"
    if code in {"name", "prop", "proper noun", "proper"}:
        return "n"
    if code in {"n", "v", "adj", "adv"}:
        return code
    return code


def _display_word_for_lookup(
    raw_forms: list[str], ecdict_row: dict[str, Any]
) -> str:
    """Keep the list's spelling unless the dictionary uses another supplied form."""
    counts = Counter(raw_forms)
    ecdict_word = str(ecdict_row.get("word") or "")
    if ecdict_word in counts:
        return ecdict_word
    if counts:
        return sorted(counts, key=lambda word: (-counts[word], raw_forms.index(word)))[0]
    return ecdict_word


def _entry_from_records(
    display_word: str,
    raw_forms: list[str],
    records: list[dict[str, Any]],
    ecdict_row: dict[str, Any],
) -> tuple[dict[str, Any] | None, str]:
    """Choose the sense for an imported word across case and POS variants.

    The original core selector only accepts four POS codes and matches kaikki
    records by exact spelling.  Imported lists include months, function words,
    abbreviations and lowercase entries such as ``core`` whose ECDICT headword
    happens to be stored uppercase.  This selector uses the ECDICT POS weights
    and gloss overlap, but groups case variants together and allows the extra
    POS codes.  It never changes the ECDICT text.
    """
    weights = _extended_pos_weights(ecdict_row["translation"])
    family_weights: dict[str, float] = {}
    for pos, weight in weights.items():
        family = _pos_family(pos)
        family_weights[family] = family_weights.get(family, 0.0) + weight
    preferred_families = sorted(family_weights, key=lambda family: -family_weights[family])

    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for record in records:
        pos = normalize_pos(record.get("pos")) or "other"
        groups[_pos_family(pos)].append(record)
    fallback_order = (
        "n", "v", "adj", "adv", "prep", "pron", "det", "num", "conj", "art",
        "intj", "aux", "abbr", "other",
    )
    ranked_families: list[str] = [family for family in preferred_families if family in groups]
    for family in fallback_order:
        if family in groups and family not in ranked_families:
            ranked_families.append(family)
    ranked_families.extend(family for family in groups if family not in ranked_families)
    family_rank = {family: index for index, family in enumerate(ranked_families)}

    raw_spellings = set(raw_forms)
    full_definition_tokens = _tokens(
        ecdict_row.get("definition", ""), _exclusions_for(display_word)
    )
    analysed: list[dict[str, Any]] = []
    for record in records:
        pos = normalize_pos(record.get("pos")) or "other"
        entry = analyze_record(
            record,
            ecdict_row,
            chosen_pos=pos,
            prefer_common_senses=True,
        )
        # ECDICT sometimes carries a single English definition whose POS label
        # does not match the list's primary sense (for example fax noun has a
        # verb-labelled gloss).  A record-level overlap with the full ECDICT
        # definition helps choose the right homograph; it does not replace text.
        full_overlap = _semantic_overlap(
            record,
            full_definition_tokens,
            display_word,
            entry.get("primary_sense_indexes") or [],
        )
        analysed.append(
            {
                **entry,
                "_full_definition_overlap": full_overlap,
                "_wordlist_sort": (
                    family_rank[_pos_family(pos)],
                    0 if record.get("word") in raw_spellings else 1,
                    -(_entry_score(entry) + full_overlap * 30),
                    -full_overlap,
                    -entry.get("semantic_overlap", 0),
                    int(entry.get("ety_num") or 1),
                    str(record.get("word") or ""),
                    str(record.get("pos") or ""),
                ),
            }
        )
    if not analysed:
        return None, "unmatched"
    analysed.sort(key=lambda entry: entry["_wordlist_sort"])
    entry = analysed[0]
    entry.pop("_wordlist_sort", None)
    entry.pop("_full_definition_overlap", None)
    return entry, "added"


def _ecdict_only_entry(
    word: str, ecdict_row: dict[str, Any]
) -> dict[str, Any]:
    weights = _extended_pos_weights(ecdict_row["translation"])
    pos = sorted(weights, key=lambda item: -weights[item])[0] if weights else "other"
    return {
        "key": f"{word}:{pos}:1",
        "word": word,
        "pos": pos,
        "pos_source": None,
        "ety_num": 1,
        "phonetic": ecdict_row.get("phonetic") or "",
        "definition_en": "",
        "definition_cn": ecdict_row.get("translation") or "",
        "definition_cn_full": ecdict_row.get("translation") or "",
        "definition_cn_source": "ecdict",
        "examples": [],
        "frequency": int(ecdict_row.get("frequency") or 0),
        "source_list": ecdict_row.get("tag") or "",
        "etymology_note": "",
        "chain": [],
        "parts": [],
        "semantic_overlap": 0,
        "primary_sense_indexes": [],
        "has_usage_example": False,
        "has_any_usage_example": False,
        "has_any_example": False,
    }


def _source_only_entry(display_word: str, spec: dict[str, Any]) -> dict[str, Any]:
    """A word-list-only phrase with no independent ECDICT or kaikki entry."""
    translation = str(spec.get("translation") or "").strip()
    if not translation:
        raise ValueError(f"source_only entry for {display_word!r} has no translation")
    pos = str(spec.get("pos") or "phrase").strip().lower()[:20] or "phrase"
    return {
        "key": f"{display_word}:{pos}:1",
        "word": display_word,
        "pos": pos,
        "pos_source": None,
        "ety_num": 1,
        "phonetic": "",
        "definition_en": "",
        "definition_cn": translation,
        "definition_cn_full": translation,
        "definition_cn_source": "wordlist",
        "examples": [],
        "frequency": 1000000,
        "source_list": "",
        "etymology_note": "",
        "chain": [],
        "parts": [],
        "semantic_overlap": 0,
        "primary_sense_indexes": [],
        "has_usage_example": False,
        "has_any_usage_example": False,
        "has_any_example": False,
    }


def _finalize_extension_entry(
    entry: dict[str, Any], display_word: str, ecdict_row: dict[str, Any]
) -> dict[str, Any]:
    entry["word"] = display_word
    entry["pos"] = str(entry.get("pos") or "other")
    entry["ety_num"] = int(entry.get("ety_num") or 1)
    entry["key"] = f"{entry['word']}:{entry['pos']}:{entry['ety_num']}"
    entry["phonetic"] = str(entry.get("phonetic") or "").strip()
    entry["definition_cn_full"] = str(
        entry.get("definition_cn_full") or ecdict_row.get("translation") or ""
    ).strip()
    entry["definition_cn"] = str(
        entry.get("definition_cn") or ecdict_row.get("translation") or ""
    ).strip()
    entry["definition_en"] = str(entry.get("definition_en") or "").strip()
    entry["definition_cn_source"] = str(entry.get("definition_cn_source") or "ecdict")
    entry["examples"] = [
        str(example).strip() for example in (entry.get("examples") or []) if str(example).strip()
    ][:3]
    entry["chain"] = list(entry.get("chain") or [])
    entry["parts"] = list(entry.get("parts") or [])
    entry["source_list"] = str(ecdict_row.get("tag") or "")
    entry["frequency"] = int(ecdict_row.get("frequency") or 0)
    entry["etymology_note"] = str(entry.get("etymology_note") or "")
    entry.pop("record", None)
    return entry


def _build_extension_entry(
    lookup: str,
    raw_forms: list[str],
    ecdict_row: dict[str, Any],
    records: list[dict[str, Any]],
    *,
    alias_note: str | None = None,
) -> tuple[dict[str, Any] | None, str, str]:
    display_word = _display_word_for_lookup(raw_forms, ecdict_row)
    entry_row = {**ecdict_row, "word": display_word}
    if records:
        entry, match_type = _entry_from_records(
            display_word, raw_forms, records, entry_row
        )
    else:
        entry, match_type = None, "fallback"
    if entry is None:
        entry = _ecdict_only_entry(display_word, entry_row)
        match_type = "fallback"
    entry = _finalize_extension_entry(entry, display_word, entry_row)
    note = alias_note or ""
    return entry, match_type, note


def build_wordlist_index(
    core_entries: list[dict[str, Any]],
) -> dict[str, Any]:
    """Resolve every manifest list against core entries and build new entries."""
    sources = load_wordlist_sources()
    manifest = sources["manifest"]
    core_by_lookup: dict[str, dict[str, Any]] = {}
    for entry in core_entries:
        lookup = normalize_lookup_word(entry["word"])
        if lookup in core_by_lookup:
            raise RuntimeError(f"duplicate core lookup spelling: {lookup}")
        core_by_lookup[lookup] = entry

    target_lookups: set[str] = set()
    for item in sources["lists"]:
        excluded = set((item["config"].get("exclusions") or {}).keys())
        target_lookups.update(
            row["lookup_word"]
            for row in item["rows"]
            if row["lookup_word"] and row["lookup_word"] not in excluded
        )
    records = load_records_for_lookups(target_lookups)
    ecdict_by_lookup: dict[str, dict[str, Any]] = {}
    for item in sources["lists"]:
        config = item["config"]
        lookups = {
            row["lookup_word"]
            for row in item["rows"]
            if row["lookup_word"] and row["lookup_word"] not in (config.get("exclusions") or {})
        }
        ecdict_by_lookup.update(
            _ecdict_rows_for_lookups(lookups, config.get("ecdict_aliases") or {})
        )

    added_entries: dict[str, dict[str, Any]] = {}
    added_by_lookup: dict[str, dict[str, Any]] = {}
    core_keys = {entry["key"] for entry in core_entries}
    wordlists: list[dict[str, Any]] = []

    for item in sources["lists"]:
        config = item["config"]
        list_id = config["id"]
        exclusions = dict(config.get("exclusions") or {})
        aliases = dict(config.get("ecdict_aliases") or {})
        source_only = dict(config.get("source_only") or {})
        lookup_to_key: dict[str, tuple[str, str, str]] = {}
        entry_rows: list[dict[str, Any]] = []
        member_keys: set[str] = set()
        lookup_counts: Counter[str] = Counter(row["lookup_word"] for row in item["rows"])

        # Resolve each distinct lookup once; per-source duplicate rows point to it.
        for lookup in sorted(lookup_counts):
            raw_forms = [row["raw_word"] for row in item["rows"] if row["lookup_word"] == lookup]
            if lookup in exclusions:
                lookup_to_key[lookup] = ("excluded", "", exclusions[lookup])
                continue
            if lookup in core_by_lookup:
                core_entry = core_by_lookup[lookup]
                raw_casefold = unicodedata.normalize("NFKC", raw_forms[0]).strip().casefold()
                note = ""
                if raw_casefold != normalize_lookup_word(raw_casefold) and raw_casefold != lookup:
                    note = f"按大小写/附加符号归一匹配现有词条 {core_entry['word']}"
                elif raw_casefold != core_entry["word"].casefold():
                    note = f"归一后匹配现有词条 {core_entry['word']}"
                lookup_to_key[lookup] = ("existing", core_entry["key"], note)
                member_keys.add(core_entry["key"])
                continue

            ecdict_row = _to_ecd_row(ecdict_by_lookup[lookup]) if lookup in ecdict_by_lookup else None
            if ecdict_row is None:
                source_spec = source_only.get(lookup)
                if not isinstance(source_spec, dict):
                    lookup_to_key[lookup] = ("unmatched", "", "ECDICT 中没有匹配的词条")
                    continue
                display_word = _display_word_for_lookup(raw_forms, {"word": raw_forms[0]})
                source_entry = _source_only_entry(display_word, source_spec)
                if source_entry["key"] in core_keys or source_entry["key"] in added_entries:
                    lookup_to_key[lookup] = (
                        "existing",
                        source_entry["key"],
                        "词条已存在",
                    )
                    member_keys.add(source_entry["key"])
                    continue
                added_entries[source_entry["key"]] = source_entry
                added_by_lookup[lookup] = source_entry
                member_keys.add(source_entry["key"])
                lookup_to_key[lookup] = (
                    "fallback",
                    source_entry["key"],
                    str(source_spec.get("note") or "中文释义来自词表原文"),
                )
                continue

            added = added_by_lookup.get(lookup)
            if added is None:
                note = ""
                if lookup in aliases:
                    note = f"词头 {raw_forms[0]} 按别名匹配 ECDICT 词条 {ecdict_row['word']}"
                entry, match_type, extra_note = _build_extension_entry(
                    lookup, raw_forms, ecdict_row, records.get(lookup, []), alias_note=note
                )
                if entry is None:
                    lookup_to_key[lookup] = ("unmatched", "", extra_note)
                    continue
                if entry["key"] in core_keys or entry["key"] in added_entries:
                    lookup_to_key[lookup] = (
                        "existing",
                        entry["key"],
                        f"同一词条已由其他词头加入：{entry['word']}",
                    )
                    added = added_entries.get(entry["key"])
                    if added is None:
                        raise RuntimeError(f"word-list key collision: {entry['key']}")
                else:
                    added_entries[entry["key"]] = entry
                    added = entry
                added_by_lookup[lookup] = added
                lookup_to_key[lookup] = (match_type, added["key"], extra_note)
            else:
                lookup_to_key[lookup] = ("added", added["key"], "")
            member_keys.add(added["key"])

        for row in item["rows"]:
            match_type, lexeme_key, note = lookup_to_key[row["lookup_word"]]
            entry_rows.append(
                {
                    "wordlist_id": list_id,
                    "seq": row["seq"],
                    "raw_word": row["raw_word"],
                    "lookup_word": row["lookup_word"],
                    "source_group": row["source_group"],
                    "match_type": match_type,
                    "lexeme_key": lexeme_key or None,
                    "note": note or None,
                }
            )

        lookup_count = len(lookup_counts)
        excluded_count = sum(1 for lookup in lookup_counts if lookup in exclusions)
        unmatched_count = sum(
            1 for lookup in lookup_counts if lookup_to_key[lookup][0] == "unmatched"
        )
        member_count = len(member_keys)
        meta = {
            "id": list_id,
            "label": str(config["label"]),
            "title": str(config["title"]),
            "sort_order": int(config.get("sort_order") or 100),
            "kind": str(config.get("kind") or "external-list"),
            "source_name": str(config.get("source_name") or ""),
            "source_url": str(config.get("source_url") or ""),
            "source_license": str(config.get("license") or ""),
            "source_license_url": str(config.get("license_url") or ""),
            "source_file": str(config.get("source_file") or ""),
            "source_sha256": str(config.get("source_sha256") or ""),
            "source_note": str(config.get("source_note") or ""),
            "row_count": len(item["rows"]),
            "lookup_count": lookup_count,
            "member_count": member_count,
            "excluded_count": excluded_count,
            "unmatched_count": unmatched_count,
        }
        wordlists.append(
            {
                "meta": meta,
                "entries": entry_rows,
                "member_keys": sorted(member_keys),
            }
        )

    wordlists.sort(key=lambda item: (item["meta"]["sort_order"], item["meta"]["id"]))
    return {
        "new_entries": list(added_entries.values()),
        "wordlists": wordlists,
        "core_keys": core_keys,
    }
