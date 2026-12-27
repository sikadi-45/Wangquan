"""Turn trimmed kaikki records into the three separate data objects.

1. Historical etymology chain (source: dict)
2. Modern word parts (source: dict, or later AI/manual enrichment)
3. Optional memory hook (only from enrichment files; never invented here)
"""

from __future__ import annotations

import re
import json
from pathlib import Path
from typing import Any

from sources import (
    LANG_NAMES,
    POS_TO_SHORT,
    ecdict_definition_lines_for_pos,
    ecdict_pos_weights,
    normalize_pos,
    primary_pos_from_translation,
    translation_lines_for_pos,
)


REL_TEMPLATES = {
    "inh": "inherited",
    "inh+": "inherited",
    "inherited": "inherited",
    "bor": "borrowed",
    "bor+": "borrowed",
    "borrowed": "borrowed",
    "der": "derived",
    "der+": "derived",
    "derived": "derived",
    "uder": "derived",
}

_LANG_PREFIX = re.compile(r"^[a-z][a-z0-9-]{0,11}:", re.IGNORECASE)
_SPACE = re.compile(r"\s+")
_TOKEN_RE = re.compile(r"[a-z]+")
_STOPWORDS = {
    "the", "and", "for", "with", "from", "into", "that", "this", "these", "those",
    "are", "was", "were", "has", "have", "had", "not", "but", "its", "their", "his",
    "her", "you", "your", "they", "them", "something", "someone", "thing", "things",
    "used", "using", "make", "made", "especially", "often", "usually", "one", "ones",
    "any", "all", "can", "may", "more", "most", "such", "other", "than", "then",
    "when", "where", "which", "who", "whom", "what", "via", "etc",
}
_SKIP_GLOSS_TAGS = {
    "obsolete",
    "archaic",
    "rare",
    "nonstandard",
    "dialectal",
    "slang",
    "historical",
    "dated",
    "vulgar",
    "offensive",
}
_META_EXAMPLE = re.compile(
    r"^(?:near[- ]?)?(?:meronyms?|synonyms?|antonyms?|holonyms?|hypernyms?|hyponyms?|"
    r"coordinate terms?|related terms?|derived terms?|usage notes?|see also|compare)\s*:",
    re.IGNORECASE,
)
_SKIPPABLE_GLOSS = re.compile(
    r"^(?:alternative(?: letter-case)? (?:form|spelling)|synonym|obsolete (?:form|spelling)|"
    r"archaic (?:form|spelling)|misspelling|ellipsis|initialism|abbreviation) of\b",
    re.IGNORECASE,
)
_SENSE_OVERRIDES: dict[str, Any] | None = None


def _sense_overrides() -> dict[str, Any]:
    global _SENSE_OVERRIDES
    if _SENSE_OVERRIDES is None:
        path = Path(__file__).resolve().parent / "data" / "sense_overrides.json"
        _SENSE_OVERRIDES = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    return _SENSE_OVERRIDES


def clean_space(text: Any) -> str:
    return _SPACE.sub(" ", str(text or "")).strip()


def _exclusions_for(word: str) -> set[str]:
    word = word.lower()
    return {word, f"{word}s", f"{word}es", f"{word}ed", f"{word}ing", f"{word}d"}


def _tokens(text: Any, exclusions: set[str] | None = None) -> set[str]:
    excluded = exclusions or set()
    return {
        token
        for token in _TOKEN_RE.findall(str(text or "").lower())
        if len(token) >= 3 and token not in _STOPWORDS and token not in excluded
    }


def _example_type(example: dict) -> str:
    return str(example.get("type") or "usage").strip().lower()


def _usable_example_text(text: str) -> bool:
    return 14 <= len(text) <= 240 and not _META_EXAMPLE.match(text)


def _clean_form(value: Any) -> str:
    form = clean_space(value)
    if form in {"", "-", "—", "?"}:
        return ""
    form = form.split("<", 1)[0].strip()
    form = _LANG_PREFIX.sub("", form, count=1)
    return form.strip("'\"")


def _clean_gloss(value: Any) -> str:
    gloss = clean_space(value)
    if not gloss or gloss in {"-", "—"}:
        return ""
    return gloss[:180]


def extract_chain(record: dict) -> list[dict[str, Any]]:
    """Extract inherited/borrowed/derived relations from etymology_templates.

    Order follows the templates: from the modern English word back toward its
    older sources.  Cognates, doublets, PIE roots and modern surface-analysis
    templates (prefix/suffix/surf) intentionally do NOT enter this chain.
    """
    links: list[dict[str, Any]] = []
    for template in record.get("etymology_templates") or []:
        name = str(template.get("name") or "").strip().lower()
        rel_type = REL_TEMPLATES.get(name)
        if not rel_type:
            continue
        args = template.get("args") or {}
        if args.get("1") not in (None, "en"):
            continue
        lang_code = clean_space(args.get("2"))
        if not lang_code:
            continue
        form = _clean_form(args.get("3"))
        if not form and args.get("4"):
            form = _clean_form(args.get("4"))
        gloss = _clean_gloss(args.get("5") or args.get("t") or args.get("gloss"))
        # Some etymology templates only name an intermediate language with no
        # surviving form (e.g. "Gaulish" alone).  A chain of "form unknown"
        # boxes adds noise rather than knowledge, so keep only links that carry
        # an actual historical form or gloss.  (In the final 8,000-word deck every word
        # still retains at least two substantive links; enforced by tests.)
        if not form and not gloss:
            continue
        lang = "/".join(LANG_NAMES.get(part.strip(), part.strip()) for part in lang_code.split(","))
        link = {
            "rel_type": rel_type,
            "lang": lang,
            "form": form,
            "gloss": gloss,
        }
        if links and all(links[-1][field] == link[field] for field in link):
            continue
        links.append(link)
    return links[:8]


def extract_etymology_note(record: dict) -> str:
    """Keep the first readable prose paragraph, dropping rendered trees."""
    text = (record.get("etymology_text") or "").replace("\r\n", "\n").replace("\r", "\n")
    if not text.strip():
        return ""
    lines = text.split("\n")
    word = clean_space(record.get("word"))
    if lines and lines[0].strip().lower() == "etymology tree":
        marker = f"English {word}"
        cut = None
        for i, line in enumerate(lines):
            if line.strip() == marker:
                cut = i
        if cut is not None:
            lines = lines[cut + 1 :]
        else:
            # Never leak a rendered tree; only accept text that starts with a
            # normal prose lead after the tree header.
            maybe = [line for line in lines[1:] if line.strip().lower().startswith(("from ", "borrowed ", "inherited ", "derived ", "coined ", "blend ", "compound ", "shortened ", "clipped "))]
            lines = maybe[:1]
    prose = "\n".join(lines).strip()
    if not prose:
        return ""
    paragraphs = [clean_space(p) for p in re.split(r"\n\s*\n", prose) if clean_space(p)]
    if not paragraphs:
        return ""
    note = paragraphs[0]
    # A few entries have the tree notes glued into the next line without a
    # blank line; the first sentence is still useful and much safer to show.
    if len(note) > 460:
        cut = note.rfind(". ", 0, 440)
        if cut >= 160:
            note = note[: cut + 1]
        else:
            note = note[:440].rstrip() + "…"
    return note if len(note) >= 35 else ""


def extract_ipa(record: dict) -> str:
    ipas = []
    for sound in record.get("sounds") or []:
        ipa = clean_space(sound.get("ipa"))
        if not ipa:
            continue
        tags = [str(t).lower() for t in (sound.get("tags") or [])]
        match = re.search(r"/([^/]+)/", ipa)
        inner = match.group(1) if match else ipa.strip("/[]")
        ipa = f"/{inner}/"
        if tags and any(t in {"general-american", "us", "american"} for t in tags):
            rank = 0
        elif tags and any(t in {"received-pronunciation", "uk", "british"} for t in tags):
            rank = 1
        elif not tags:
            rank = 2
        else:
            rank = 3
        ipas.append((rank, len(ipa), ipa))
    if not ipas:
        return ""
    ipas.sort(key=lambda item: (item[0], item[1]))
    return ipas[0][2]


def primary_sense_indexes(record: dict, def_tokens: set[str], word: str) -> list[int]:
    """Choose the common senses without chasing an obscure dictionary match.

    Wiktionary sometimes orders a rare sense first (e.g. regular = monastic),
    while a late sense can be the everyday one (truck = motor vehicle).  We
    start from the first unmarked sense.  Only when that sense has no lexical
    overlap with ECDICT's first two definitions do we look for a later sense
    that does.  This avoids matching a word's 8th sense merely because it
    copies ECDICT's 3rd gloss word-for-word.
    """
    exclusions = _exclusions_for(word)
    senses = record.get("senses") or []
    scored: list[dict[str, Any]] = []
    for index, sense in enumerate(senses):
        tags = {str(t).lower() for t in (sense.get("tags") or [])}
        gloss_text = " ".join(sense.get("glosses") or [])
        overlap = len(def_tokens & _tokens(gloss_text, exclusions))
        scored.append({"index": index, "overlap": overlap, "marked": bool(tags & _SKIP_GLOSS_TAGS)})
    if not scored:
        return []
    unmarked = [item for item in scored if not item["marked"]]
    preferred = unmarked or scored
    first = preferred[0]
    if def_tokens and first["overlap"] == 0:
        later = sorted(
            [item for item in preferred if item["overlap"] > 0],
            key=lambda item: (-item["overlap"], item["index"]),
        )
        if later:
            return [later[0]["index"]]
    chosen = [item["index"] for item in preferred[:2]]
    return sorted(chosen)


def common_sense_indexes(record: dict) -> list[int]:
    """First two unmarked senses, used by imported-word cards.

    Imported lists include many basic function words whose Wiktionary entry
    has a dozen everyday senses.  Chasing a single lexical match against a
    wrapped ECDICT definition can land on a late technical sense (``to`` once
    matched exponentiation).  The first unmarked senses are the safer learner
    default for these additions; the original 8,000-word selector keeps using
    :func:`primary_sense_indexes`.
    """
    senses = record.get("senses") or []
    unmarked = [
        index
        for index, sense in enumerate(senses)
        if not ({str(t).lower() for t in (sense.get("tags") or [])} & _SKIP_GLOSS_TAGS)
    ]
    return (unmarked or list(range(len(senses))))[:2]


def extract_examples(record: dict, word: str, primary_indexes: list[int] | None = None) -> list[str]:
    """Pick up to three short kaikki examples; never fabricate one."""
    primary = set(primary_indexes or [])
    senses = record.get("senses") or []
    # If the primary senses contain a real usage example, keep the examples on
    # that meaning instead of padding with a modern example from a homonym
    # sense.  Quotations may still be used when a primary sense has no modern
    # usage line.
    primary_has_usage = any(
        _example_type(example) != "quotation" and _usable_example_text(clean_space(example.get("text")))
        for index in primary
        if 0 <= index < len(senses)
        for example in (senses[index].get("examples") or [])
    )
    pool: list[tuple[int, int, int, int, int, str]] = []
    seen: set[str] = set()
    for sense_index, sense in enumerate(record.get("senses") or []):
        if primary and primary_has_usage and sense_index not in primary:
            continue
        for example_index, example in enumerate(sense.get("examples") or []):
            text = clean_space(example.get("text"))
            if not _usable_example_text(text):
                continue
            typ = _example_type(example)
            if typ == "example":
                pref = 0
            elif typ in {"usage", "usage example", "none"}:
                pref = 1
            elif typ == "quotation":
                pref = 2
            else:
                pref = 1
            norm = text.casefold()
            if norm in seen:
                continue
            seen.add(norm)
            contains = 0 if re.search(rf"\b{re.escape(word.lower())}\b", norm) else 1
            in_primary = 0 if (not primary or sense_index in primary) else 1
            # Prefer examples for the card's primary sense, then dictionary
            # usage examples, then natural, short sentences.
            if in_primary == 0 and pref <= 1:
                group = 0
            elif pref <= 1:
                group = 1
            elif in_primary == 0:
                group = 2
            else:
                group = 3
            pool.append(
                (
                    group,
                    pref,
                    contains,
                    len(text),
                    sense_index * 100 + example_index,
                    text,
                )
            )
    pool.sort(key=lambda item: (item[0], item[1], item[2], item[3], item[4]))
    chosen: list[str] = []
    for _in_primary, pref, _contains, _length, _order, text in pool:
        if pref == 2 and chosen:
            # Quotations are a last-resort fallback; dictionary examples win.
            continue
        chosen.append(text)
        if len(chosen) >= 3:
            break
    return chosen


def has_usage_example(record: dict, primary_indexes: list[int] | None = None) -> bool:
    """True when the card's primary sense has a real example/usage line.

    A modern example for an unrelated homonym does not make a good card, so
    only the selected primary senses count.
    """
    senses = record.get("senses") or []
    indexes = (
        [index for index in primary_indexes if 0 <= index < len(senses)]
        if primary_indexes is not None
        else list(range(len(senses)))
    )
    for index in indexes:
        sense = senses[index]
        for example in sense.get("examples") or []:
            text = clean_space(example.get("text"))
            if _example_type(example) != "quotation" and _usable_example_text(text):
                return True
    return False


def has_any_example(record: dict) -> bool:
    """True when kaikki carries at least one usable example, quotation allowed.

    The expanded 8,000-word bank needs a little more headroom than the strict
    primary-usage gate.  Records that only have a dictionary quotation are
    accepted as a last tier (extract_examples keeps at most one such quote), and
    records without any usable example are still rejected.
    """
    for sense in record.get("senses") or []:
        for example in sense.get("examples") or []:
            if _usable_example_text(clean_space(example.get("text"))):
                return True
    return False


def extract_definitions(record: dict, primary_indexes: list[int] | None = None) -> str:
    defs: list[str] = []
    seen: set[str] = set()
    senses = record.get("senses") or []
    primary = [i for i in (primary_indexes or []) if 0 <= i < len(senses)]
    ordered_indexes = primary + [i for i in range(len(senses)) if i not in primary]
    if primary:
        # If semantic matching found a primary sense, do not pad with unrelated
        # homonym senses just to reach two lines.
        for index in primary:
            sense = senses[index]
            for gloss in sense.get("glosses") or []:
                text = clean_space(gloss)
                if text and text not in seen and len(text) >= 3 and not _SKIPPABLE_GLOSS.match(text):
                    seen.add(text)
                    defs.append(text[:260])
                    if len(defs) >= 2:
                        return "\n".join(defs)
        if defs:
            return "\n".join(defs)
    for allow_marked in (False, True):
        for index in ordered_indexes:
            sense = senses[index]
            tags = {str(t).lower() for t in (sense.get("tags") or [])}
            if not allow_marked and tags & _SKIP_GLOSS_TAGS:
                continue
            for gloss in sense.get("glosses") or []:
                text = clean_space(gloss)
                if not text or text in seen or len(text) < 3 or _SKIPPABLE_GLOSS.match(text):
                    continue
                seen.add(text)
                defs.append(text[:260])
                if len(defs) >= 2:
                    return "\n".join(defs)
    return "\n".join(defs)


def _clean_part(value: Any) -> str:
    part = clean_space(value)
    part = part.split("<", 1)[0].strip()
    part = _LANG_PREFIX.sub("", part, count=1)
    return part.strip("-— ")


def extract_parts(record: dict, word: str) -> list[dict[str, str]]:
    """Extract explicit English surface analysis from prefix/suffix templates.

    These are *modern* word parts and are stored separately from etymology
    links.  We never turn a historical relation template into a word-part
    decomposition.  When the dictionary offers no clear analysis, the list is
    empty and a future AI enrichment pass may fill it (marked source='ai').
    """
    parts: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()

    def add(part: str, kind: str, meaning: str = "") -> None:
        # ``part`` is already display-normalised (e.g. re-, -ion); only trim
        # surrounding whitespace here so we do not remove those meaningful
        # affix hyphens again.
        part = clean_space(part)
        if not part or len(part) > 30:
            return
        key = (part.casefold(), kind)
        if key in seen:
            return
        seen.add(key)
        parts.append({"part": part, "kind": kind, "meaning": clean_space(meaning)})

    surface_templates = {"prefix", "prefixes", "suffix", "suffixes", "compound", "compounds", "af", "af+", "surf"}
    # Find the first English surface-analysis template and use only that one
    # analysis, so two different dictionary analyses are not mixed together.
    # ``af``/``surf`` are Wiktionary surface-analysis templates, not historical
    # relation templates; they are read here only as modern word parts.
    for template in record.get("etymology_templates") or []:
        name = str(template.get("name") or "").strip().lower()
        args = template.get("args") or {}
        if name not in surface_templates or args.get("1") not in (None, "en"):
            continue
        raw_parts: list[tuple[str, str]] = []
        invalid = False
        if name in {"suffix", "suffixes"}:
            raw_parts = [(args.get("2"), "root"), (args.get("3"), "suffix")]
        elif name in {"prefix", "prefixes"}:
            raw_parts = [(args.get("2"), "prefix"), (args.get("3"), "root")]
        elif name in {"compound", "compounds"}:
            index = 2
            while args.get(str(index)):
                raw_parts.append((args.get(str(index)), "root"))
                index += 1
        else:  # af / af+ / surf
            index = 2
            while args.get(str(index)):
                raw = str(args.get(str(index)))
                if ":" in raw and not raw.lower().startswith("en:"):
                    invalid = True
                    break
                stripped = raw.strip()
                if stripped.endswith("-") and len(stripped) > 1:
                    kind = "prefix"
                elif stripped.startswith("-") and len(stripped) > 1:
                    kind = "suffix"
                else:
                    kind = "root"
                raw_parts.append((raw, kind))
                index += 1
        if invalid or len(raw_parts) < 2:
            continue
        candidate_parts: list[tuple[str, str, str]] = []
        for raw, kind in raw_parts:
            if raw is None:
                invalid = True
                break
            cleaned = _clean_part(raw)
            if not cleaned:
                invalid = True
                break
            if kind == "prefix":
                cleaned = f"{cleaned}-"
            elif kind == "suffix":
                cleaned = f"-{cleaned}"
            candidate_parts.append((cleaned, kind, ""))
        if invalid or len(candidate_parts) < 2:
            continue
        for part, kind, meaning in candidate_parts:
            add(part, kind, meaning)
        if len(parts) >= 2:
            break

    # Guard against a degenerate one-piece "analysis".
    if len(parts) < 2:
        return []
    return parts[:6]


def extract_parts_from_note(note: str) -> list[dict[str, str]]:
    """Fallback for clean dictionary prose such as ``equivalent to slow + -ly``.

    Only simple, ASCII English pieces of at least two morphemes are accepted.
    Historical chains and foreign-language prose are never parsed into modern
    word parts.
    """
    if not note:
        return []
    match = re.search(
        r"(?:equivalent to|morphologically|by surface analysis[,:]?|surface analysis[,:])\s+([^.;]+)",
        note,
        re.IGNORECASE,
    )
    if not match:
        return []
    clause = re.split(r"[,;]", match.group(1), maxsplit=1)[0].strip()
    if "puristic" in clause.lower() or "modern french" in clause.lower():
        return []
    parts: list[dict[str, str]] = []
    for raw in clause.split("+"):
        token = clean_space(re.sub(r"\([^)]*\)", "", raw))
        if not token or not re.fullmatch(r"[-A-Za-z][A-Za-z'-]*", token) or len(token) > 28:
            return []
        if token.endswith("-") and len(token) > 1:
            kind = "prefix"
            token = f"{_clean_part(token)}-"
        elif token.startswith("-") and len(token) > 1:
            kind = "suffix"
            token = f"-{_clean_part(token)}"
        else:
            kind = "root"
            token = _clean_part(token)
        if not token.strip("-"):
            return []
        parts.append({"part": token, "kind": kind, "meaning": ""})
    return parts if len(parts) >= 2 else []


def _semantic_overlap(record: dict, def_tokens: set[str], word: str, primary_indexes: list[int]) -> int:
    if not def_tokens:
        return 0
    exclusions = _exclusions_for(word)
    senses = record.get("senses") or []
    indexes = primary_indexes or list(range(min(3, len(senses))))
    glosses = " ".join(
        gloss for index in indexes if 0 <= index < len(senses) for gloss in (senses[index].get("glosses") or [])
    )
    return len(def_tokens & _tokens(glosses, exclusions))


def analyze_record(
    record: dict,
    ecdict_row: dict,
    chosen_pos: str | None = None,
    *,
    prefer_common_senses: bool = False,
) -> dict[str, Any]:
    word = ecdict_row["word"]
    pos = chosen_pos or normalize_pos(record.get("pos"))
    chain = extract_chain(record)
    note = extract_etymology_note(record)
    ipa = extract_ipa(record) or ecdict_row.get("phonetic", "")
    # Only ECDICT's first definition for this POS is used to disambiguate the
    # common sense.  Including later lines made incidental words ("experience")
    # pull in an exotic religious sense of "vision".
    def_lines = ecdict_definition_lines_for_pos(ecdict_row.get("definition", ""), pos or "", limit=1)
    def_tokens = _tokens(" ".join(def_lines), _exclusions_for(word))
    primary_indexes = (
        common_sense_indexes(record)
        if prefer_common_senses
        else primary_sense_indexes(record, def_tokens, word)
    )
    override = _sense_overrides().get(word)
    if override and override.get("pos") == pos:
        valid = [i for i in override.get("sense_indexes", []) if 0 <= int(i) < len(record.get("senses") or [])]
        if valid:
            primary_indexes = sorted(int(i) for i in valid)
    examples = extract_examples(record, word, primary_indexes)
    definition_en = extract_definitions(record, primary_indexes)
    parts = extract_parts(record, word)
    if not parts:
        parts = extract_parts_from_note(note)
    ety_num = int(record.get("etymology_number") or 1)
    overlap = _semantic_overlap(record, def_tokens, word, primary_indexes)
    return {
        "key": f"{word}:{pos}:{ety_num}",
        "word": word,
        "pos": pos,
        "pos_source": record.get("pos"),
        "ety_num": ety_num,
        "phonetic": ipa,
        "definition_en": definition_en,
        "definition_cn": "\n".join(translation_lines_for_pos(ecdict_row["translation"], pos or "")),
        "definition_cn_full": ecdict_row["translation"],
        "examples": examples,
        "frequency": int(ecdict_row["frequency"]),
        "source_list": ecdict_row["tag"],
        "etymology_note": note,
        "chain": chain,
        "parts": parts,
        "semantic_overlap": overlap,
        "primary_sense_indexes": primary_indexes,
        "has_usage_example": has_usage_example(record, primary_indexes),
        "has_any_usage_example": has_usage_example(record, None),
        "has_any_example": has_any_example(record),
        "record": record,
    }


def choose_primary_record(word: str, records: list[dict], ecdict_row: dict) -> dict[str, Any] | None:
    """Pick the main ECDICT POS, then its best-matching kaikki entry/senses.

    Within that POS, entries whose definitions overlap ECDICT's English
    definition win (e.g. truck → vehicle, not the archaic barter entry).  We
    never jump to a different POS just because that entry has a longer
    etymology chain; that was how an earlier draft ended up teaching the
    archaic noun ``settle`` (a wooden bench) instead of the verb.
    """
    weights = ecdict_pos_weights(ecdict_row["translation"])
    if not weights:
        guessed = primary_pos_from_translation(ecdict_row["translation"])
        weights = {guessed: 1.0} if guessed else {}
    pos_order = sorted(
        [p for p in weights if p in POS_TO_SHORT.values()],
        key=lambda p: -weights[p],
    )
    seen_pos: set[str] = set()
    for pos in pos_order:
        seen_pos.add(pos)
        records_for_pos = [
            r for r in records if r.get("word") == word and r.get("pos") in POS_TO_SHORT and POS_TO_SHORT[r["pos"]] == pos
        ]
        if not records_for_pos:
            continue
        analysed = [analyze_record(record, ecdict_row, pos) for record in records_for_pos]
        # Keep only entries that pass quality if at least one does.  If none
        # do, return the best one anyway so the selection gate can reject it.
        passing = [item for item in analysed if passes_selection_quality(item)]
        pool = passing or analysed
        for item in pool:
            item["_score"] = (
                item["semantic_overlap"] * 30
                + (16 if item["examples"] else 0)
                + (10 if item["has_usage_example"] else 0)
                + min(len(item["chain"]), 6) * 3
                + (5 if item["etymology_note"] else 0)
                + (8 if item["phonetic"] else 0)
                + min(len(item["parts"]), 3) * 2
                - max(0, item["ety_num"] - 1) * 2
            )
        pool.sort(
            key=lambda a: (
                -a["_score"],
                -a["semantic_overlap"],
                a["ety_num"],
                a["record"].get("pos") or "",
                a["key"],
            )
        )
        return pool[0]
    # If kaikki has no entry for ECDICT's POS, no reliable learner card exists
    # for this word in the prototype; rejecting it is safer than switching.
    return None


def passes_selection_quality(entry: dict[str, Any]) -> bool:
    """A word must carry real meaning, listening help, examples and etymology."""
    return bool(
        entry["examples"]
        and entry.get("has_any_example")
        and entry["phonetic"]
        and entry["definition_en"]
        and entry["definition_cn"]
        and len(entry["chain"]) >= 2
    )
