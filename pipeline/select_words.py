"""Choose the 8,000-word product deck from the source cache.

The resulting ``data/selection.json`` is the provenance record for the shared
dictionary.  Selection is deterministic: ECDICT frequency order → quality gate
→ the first 8,000 eligible words.  CET4/CET6/IELTS scoping happens later from
the per-word ECDICT tags, so one word is never duplicated across decks.
"""

from __future__ import annotations

import json
from collections import Counter
from pathlib import Path
from typing import Any

from etymology import choose_primary_record, passes_selection_quality
from sources import (
    CACHE_DIR,
    KAIKKI_CACHE,
    ROOT,
    SELECT_COUNT,
    SELECT_START_INDEX,
    load_ecdict_candidates,
)


SELECTION_PATH = ROOT / "data" / "selection.json"


def load_records_by_word() -> dict[str, list[dict]]:
    if not KAIKKI_CACHE.exists():
        raise FileNotFoundError(
            f"kaikki cache not found: {KAIKKI_CACHE}. Run `python pipeline/extract_kaikki.py` first."
        )
    grouped: dict[str, list[dict]] = {}
    with KAIKKI_CACHE.open("r", encoding="utf-8") as handle:
        for line in handle:
            if not line.strip():
                continue
            record = json.loads(line)
            grouped.setdefault(record["word"], []).append(record)
    return grouped


def select_words(verbose: bool = True) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    candidates = load_ecdict_candidates()
    if not candidates:
        raise RuntimeError("ECDICT candidate pool is empty")
    records_by_word = load_records_by_word()

    eligible: list[tuple[dict, dict[str, Any]]] = []
    missing = 0
    poor: Counter[str] = Counter()
    for candidate in candidates:
        word = candidate["word"]
        records = records_by_word.get(word, [])
        primary = choose_primary_record(word, records, candidate)
        if primary is None:
            missing += 1
            continue
        if not passes_selection_quality(primary):
            poor["examples" if not primary["examples"] else "gate"] += 1
            continue
        eligible.append((candidate, primary))

    pool = [item for item in eligible if item[0]["rank"] > SELECT_START_INDEX]
    if len(pool) < SELECT_COUNT:
        raise RuntimeError(
            f"Only {len(pool)} quality candidates after rank {SELECT_START_INDEX}; "
            f"need {SELECT_COUNT}. Lower SELECT_START_INDEX or relax quality gates."
        )
    chosen = pool[:SELECT_COUNT]

    entries: list[dict[str, Any]] = []
    for candidate, primary in chosen:
        entry = dict(primary)
        entry["rank"] = candidate["rank"]
        entries.append(entry)

    selection = {
        "dictionary": {
            "name": f"{SELECT_COUNT} 词考试词库",
            "word_count": len(entries),
            "selection_note": (
                "按 ECDICT 词频顺序筛选 CET4/CET6/IELTS/TOEFL/GRE/GK/KY 标签词与高频通用词，"
                "再通过 kaikki 数据质量门槛。CET4/CET6/IELTS 背诵范围在完整词库上按词条标签筛选，"
                "不同考试范围可以共享同一个词条及学习进度。"
            ),
            "exam_tag_counts": {
                tag: sum(
                    1
                    for entry in entries
                    if tag in str(entry.get("source_list") or "").split()
                )
                for tag in ("cet4", "cet6", "ielts", "toefl", "gre", "gk", "ky")
            },
        },
        "source": {
            "ecdict": "stardict.db (ECDICT)",
            "kaikki": "kaikki.org-dictionary-English.jsonl (Wiktionary, CC BY-SA 4.0)",
        },
        "rank_window": {
            "first_rank": chosen[0][0]["rank"],
            "last_rank": chosen[-1][0]["rank"],
            "eligible_before_start": len(eligible),
        },
        "words": [
            {
                "key": e["key"],
                "word": e["word"],
                "pos": e["pos"],
                "rank": e["rank"],
                "frequency": e["frequency"],
                "chain_links": len(e["chain"]),
                "parts": len(e["parts"]),
            }
            for e in entries
        ],
    }
    if verbose:
        print(
            f"[select] candidates={len(candidates)} with_record={len(candidates) - missing} "
            f"eligible={len(eligible)} missing_record={missing}"
        )
        print(
            f"[select] window ranks {chosen[0][0]['rank']}..{chosen[-1][0]['rank']} "
            f"({chosen[0][0]['word']} .. {chosen[-1][0]['word']})"
        )
        print(
            "[select] first words:",
            ", ".join(e["word"] for e in entries[:20]),
            "... last words:",
            ", ".join(e["word"] for e in entries[-10:]),
        )
    return entries, selection


def write_selection(entries: list[dict[str, Any]], selection: dict[str, Any]) -> None:
    SELECTION_PATH.parent.mkdir(parents=True, exist_ok=True)
    SELECTION_PATH.write_text(json.dumps(selection, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    (CACHE_DIR / "selected_entries.json").write_text(
        json.dumps(entries, ensure_ascii=False), encoding="utf-8"
    )


def main() -> None:
    entries, selection = select_words()
    write_selection(entries, selection)
    print(f"[select] wrote {SELECTION_PATH}")


if __name__ == "__main__":
    main()
