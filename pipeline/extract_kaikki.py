"""One-off / repeatable offline scan of the 3.4 GB kaikki JSONL dump.

Usage:
    python pipeline/extract_kaikki.py

The scan is split into byte ranges and runs in several processes.  Only records
whose headword is in the ECDICT candidate pool are kept, and each record is
trimmed to the fields the dictionary pipeline actually consumes.  The result is
the reusable cache ``.pipeline-cache/kaikki_records.jsonl``.
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

from sources import (
    CACHE_DIR,
    CANDIDATES_CACHE,
    KAIKKI_CACHE,
    KAIKKI_JSONL,
    load_ecdict_candidates,
)


def _trim_record(record: dict) -> dict:
    return {
        "word": record.get("word"),
        "pos": record.get("pos"),
        "etymology_number": record.get("etymology_number"),
        "etymology_templates": [
            {"name": t.get("name"), "args": t.get("args") or {}}
            for t in (record.get("etymology_templates") or [])
        ],
        "etymology_text": (record.get("etymology_text") or "")[:8000],
        "sounds": [
            {k: s[k] for k in ("ipa", "enpr", "tags") if k in s}
            for s in (record.get("sounds") or [])
            if "ipa" in s or "enpr" in s
        ][:12],
        "senses": [
            {
                "glosses": (s.get("glosses") or [])[:6],
                "tags": s.get("tags") or [],
                "examples": [
                    {"text": (ex.get("text") or "")[:400], "type": ex.get("type")}
                    for ex in (s.get("examples") or [])
                    if ex.get("text")
                ][:20],
            }
            for s in (record.get("senses") or [])
        ][:25],
    }


def _scan_chunk(task: tuple) -> tuple[int, int, str]:
    """Scan one byte range and write matching trimmed records to a part file."""
    index, path, wanted_list, start, end, out_path = task
    wanted = set(wanted_list)
    matches = 0
    scanned = 0

    with open(path, "rb") as handle:
        if start > 0:
            handle.seek(start - 1)
            handle.readline()  # discard the partial line at the range boundary
        else:
            handle.seek(0)

        with open(out_path, "w", encoding="utf-8") as out:
            while handle.tell() < end:
                line = handle.readline()
                if not line:
                    break
                scanned += 1
                # The English dump is ~3.4 GB.  Parsing every line is the honest
                # cost of not trusting a brittle string pre-filter.
                record = json.loads(line)
                if record.get("lang_code") != "en" or record.get("word") not in wanted:
                    continue
                out.write(json.dumps(_trim_record(record), ensure_ascii=False) + "\n")
                matches += 1
    return index, scanned, str(out_path), matches


def main() -> None:
    started = time.time()
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    if not KAIKKI_JSONL.exists():
        raise FileNotFoundError(f"kaikki JSONL not found: {KAIKKI_JSONL}")

    candidates = load_ecdict_candidates()
    CANDIDATES_CACHE.write_text(
        json.dumps(candidates, ensure_ascii=False), encoding="utf-8"
    )
    wanted = [row["word"] for row in candidates]
    print(f"[extract] ECDICT candidate pool: {len(wanted)} words")

    size = KAIKKI_JSONL.stat().st_size
    # Windows sandboxes may block the named pipes used by multiprocessing, so
    # this deliberately uses one streaming pass.  It is a one-off preprocessing
    # step, not part of the product, and the trimmed cache makes later rebuilds
    # instant.  Progress is printed every 100k lines.
    part_path = CACHE_DIR / "kaikki_part_0.jsonl"
    matches = 0
    scanned = 0
    wanted_set = set(wanted)
    with KAIKKI_JSONL.open("rb") as handle, part_path.open("w", encoding="utf-8") as out:
        for line in handle:
            scanned += 1
            record = json.loads(line)
            if record.get("lang_code") != "en" or record.get("word") not in wanted_set:
                if scanned % 100000 == 0:
                    print(f"[extract] {scanned:,} lines, {matches:,} kept, {time.time() - started:.1f}s", flush=True)
                continue
            out.write(json.dumps(_trim_record(record), ensure_ascii=False) + "\n")
            matches += 1
            if scanned % 100000 == 0:
                print(f"[extract] {scanned:,} lines, {matches:,} kept, {time.time() - started:.1f}s", flush=True)
    total_matches = matches
    total_scanned = scanned
    print(f"[extract] scan done: {scanned:,} lines, {matches:,} kept, {time.time() - started:.1f}s", flush=True)

    # Stable ordering: word, POS, etymology number, then original record fields.
    all_records = []
    with part_path.open("r", encoding="utf-8") as handle:
        all_records.extend(json.loads(line) for line in handle if line.strip())
    all_records.sort(
        key=lambda r: (
            r.get("word") or "",
            r.get("pos") or "",
            r.get("etymology_number") or 0,
            json.dumps(r.get("etymology_templates") or [], sort_keys=True, ensure_ascii=False),
        )
    )
    with KAIKKI_CACHE.open("w", encoding="utf-8") as out:
        for record in all_records:
            out.write(json.dumps(record, ensure_ascii=False) + "\n")
    part_path.unlink(missing_ok=True)

    print(
        f"[extract] scanned {total_scanned:,} lines, kept {total_matches:,} "
        f"records -> {KAIKKI_CACHE} ({KAIKKI_CACHE.stat().st_size / 1e6:.1f} MB, "
        f"{time.time() - started:.1f}s)"
    )


if __name__ == "__main__":
    main()
