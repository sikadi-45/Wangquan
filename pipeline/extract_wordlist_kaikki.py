"""Extract kaikki records for words that only exist in imported word lists.

The default 8,000-word candidate cache is intentionally left untouched.  This
script scans the original 3.4 GB dump for list words that are not already in
the candidate cache and writes a separate trimmed cache.  Run it after adding
or changing a word list, then rebuild the dictionary.

    python pipeline/extract_wordlist_kaikki.py
"""

from __future__ import annotations

import json
import time
from pathlib import Path

from extract_kaikki import _trim_record
from sources import KAIKKI_CACHE, KAIKKI_JSONL
from wordlists import (
    WORDLIST_KAIKKI_CACHE,
    collect_wordlist_lookups,
    load_wordlist_sources,
    normalize_lookup_word,
)


def main() -> None:
    started = time.time()
    sources = load_wordlist_sources()
    wanted = collect_wordlist_lookups(sources)
    # Only the candidate cache counts as already present.  The extra cache is
    # rebuilt from scratch here; consulting it would drop previously extracted
    # rows for another list on the next run.
    cached: set[str] = set()
    if KAIKKI_CACHE.exists():
        with KAIKKI_CACHE.open("r", encoding="utf-8") as handle:
            for line in handle:
                if not line.strip():
                    continue
                lookup = normalize_lookup_word(json.loads(line).get("word"))
                if lookup in wanted:
                    cached.add(lookup)
    missing = wanted - cached
    print(
        f"[wordlists] targets={len(wanted)} already_cached={len(cached)} missing={len(missing)}",
        flush=True,
    )
    if not KAIKKI_JSONL.exists():
        raise FileNotFoundError(f"kaikki JSONL not found: {KAIKKI_JSONL}")

    WORDLIST_KAIKKI_CACHE.parent.mkdir(parents=True, exist_ok=True)
    temp_path = WORDLIST_KAIKKI_CACHE.with_suffix(".jsonl.tmp")
    records: list[dict] = []
    scanned = 0
    matches = 0
    if missing:
        with KAIKKI_JSONL.open("rb") as handle:
            for line in handle:
                scanned += 1
                record = json.loads(line)
                word = record.get("word")
                if (
                    record.get("lang_code") != "en"
                    or not isinstance(word, str)
                    or normalize_lookup_word(word) not in missing
                ):
                    if scanned % 100000 == 0:
                        print(
                            f"[wordlists] {scanned:,} lines, {matches:,} kept, "
                            f"{time.time() - started:.1f}s",
                            flush=True,
                        )
                    continue
                records.append(_trim_record(record))
                matches += 1
    records.sort(
        key=lambda record: (
            normalize_lookup_word(record.get("word")),
            record.get("word") or "",
            record.get("pos") or "",
            record.get("etymology_number") or 0,
            json.dumps(record.get("etymology_templates") or [], sort_keys=True, ensure_ascii=False),
        )
    )
    with temp_path.open("w", encoding="utf-8") as out:
        for record in records:
            out.write(json.dumps(record, ensure_ascii=False) + "\n")
    temp_path.replace(WORDLIST_KAIKKI_CACHE)
    print(
        f"[wordlists] scanned={scanned:,} lines kept={matches:,} records "
        f"-> {WORDLIST_KAIKKI_CACHE} ({WORDLIST_KAIKKI_CACHE.stat().st_size / 1e6:.1f} MB, "
        f"{time.time() - started:.1f}s)",
        flush=True,
    )


if __name__ == "__main__":
    main()
