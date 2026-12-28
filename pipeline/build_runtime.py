"""Build the compressed dictionaries sent to the browser.

The product reads the source dictionary at ``app/data/dict.sqlite``.  Shipping
that file directly makes a first visit download 16 MB before the first card can
be shown, so this step writes two smaller runtime artifacts:

* ``dict.runtime.sqlite.gz``: the complete runtime schema/data, minus columns
  and tables that only the build/test pipeline uses, gzip-compressed.
* ``dict.bootstrap.sqlite.gz``: the same schema containing the 600 highest
  priority new words for every selectable scope.  It is enough to render and
  study the first day for a brand-new user while the full dictionary downloads
  in the background.

Usage:
    python pipeline/build_runtime.py
"""

from __future__ import annotations

import gzip
import os
import sqlite3
import tempfile
from pathlib import Path

from sources import ROOT


SOURCE_DB = ROOT / "app" / "data" / "dict.sqlite"
RUNTIME_GZ = ROOT / "app" / "data" / "dict.runtime.sqlite.gz"
BOOTSTRAP_GZ = ROOT / "app" / "data" / "dict.bootstrap.sqlite.gz"
BOOTSTRAP_WORDS_PER_SCOPE = 600

# The runtime never reads these.  ``wordlist_entry`` only records import
# provenance; ``definition_cn_full`` and ``source_list`` are build/legacy
# fields.  Keeping them out lowers both the SQLite file and its gzip payload.
UNUSED_RUNTIME_COLUMNS = ("definition_cn_full", "source_list")
UNUSED_RUNTIME_TABLES = ("wordlist_entry",)


def _write_gzip(path: Path, data: bytes) -> None:
    """Write deterministic gzip output (stable mtime and no file name)."""
    with path.open("wb") as handle:
        handle.write(gzip.compress(data, compresslevel=9, mtime=0))


def _top_keys(con: sqlite3.Connection, scope: str, limit: int) -> list[str]:
    if scope == "all":
        rows = con.execute(
            "SELECT key FROM lexeme ORDER BY frequency, word LIMIT ?",
            (limit,),
        ).fetchall()
    else:
        rows = con.execute(
            """
            SELECT l.key
            FROM wordlist_member m
            JOIN lexeme l ON l.key = m.lexeme_key
            WHERE m.wordlist_id = ?
            ORDER BY l.frequency, l.word
            LIMIT ?
            """,
            (scope, limit),
        ).fetchall()
    return [row[0] for row in rows]


def _assert_dictionary(con: sqlite3.Connection, label: str) -> None:
    integrity = con.execute("PRAGMA integrity_check").fetchone()[0]
    if integrity != "ok":
        raise RuntimeError(f"{label} integrity check failed: {integrity}")
    violations = con.execute("PRAGMA foreign_key_check").fetchall()
    if violations:
        raise RuntimeError(f"{label} has foreign-key violations: {violations[:3]}")


def build_runtime_assets(source: Path = SOURCE_DB) -> dict[str, int]:
    """Regenerate both compressed runtime artifacts from *source*."""
    source = Path(source)
    if not source.exists():
        raise FileNotFoundError(f"dictionary source not found: {source}")

    cache_dir = ROOT / ".pipeline-cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    runtime_fd, runtime_name = tempfile.mkstemp(
        prefix="wangquan-runtime-full-", suffix=".sqlite", dir=cache_dir
    )
    os.close(runtime_fd)
    bootstrap_fd, bootstrap_name = tempfile.mkstemp(
        prefix="wangquan-runtime-bootstrap-", suffix=".sqlite", dir=cache_dir
    )
    os.close(bootstrap_fd)
    runtime_path = Path(runtime_name)
    bootstrap_path = Path(bootstrap_name)
    try:

        source_db = sqlite3.connect(source)
        runtime = sqlite3.connect(runtime_path)
        try:
            source_db.backup(runtime)
            runtime.execute("PRAGMA foreign_keys = OFF")
            for table in UNUSED_RUNTIME_TABLES:
                exists = runtime.execute(
                    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
                    (table,),
                ).fetchone()
                if exists:
                    runtime.execute(f"DROP TABLE {table}")
            for column in UNUSED_RUNTIME_COLUMNS:
                columns = {
                    row[1] for row in runtime.execute("PRAGMA table_info(lexeme)").fetchall()
                }
                if column in columns:
                    runtime.execute(f"ALTER TABLE lexeme DROP COLUMN {column}")
            runtime.commit()
            runtime.execute("PRAGMA foreign_keys = ON")
            runtime.execute("VACUUM")
            _assert_dictionary(runtime, "runtime dictionary")
            runtime_bytes = runtime_path.read_bytes()
        finally:
            runtime.close()
            source_db.close()

        _write_gzip(RUNTIME_GZ, runtime_bytes)

        runtime = sqlite3.connect(runtime_path)
        bootstrap = sqlite3.connect(bootstrap_path)
        try:
            runtime.backup(bootstrap)
            bootstrap.execute("PRAGMA foreign_keys = OFF")
            scopes: dict[str, list[str]] = {
                "all": _top_keys(runtime, "all", BOOTSTRAP_WORDS_PER_SCOPE)
            }
            for (scope,) in runtime.execute(
                "SELECT id FROM wordlist ORDER BY sort_order, id"
            ).fetchall():
                scopes[scope] = _top_keys(runtime, scope, BOOTSTRAP_WORDS_PER_SCOPE)

            hydrated = sorted({key for keys in scopes.values() for key in keys})
            bootstrap.execute("CREATE TEMP TABLE keep_keys (key TEXT PRIMARY KEY)")
            bootstrap.executemany(
                "INSERT INTO keep_keys (key) VALUES (?)",
                [(key,) for key in hydrated],
            )
            for table in ("etymology_link", "word_part", "root_index", "wordlist_member"):
                bootstrap.execute(
                    f"DELETE FROM {table} "
                    f"WHERE lexeme_key NOT IN (SELECT key FROM keep_keys)"
                )
            bootstrap.execute("DELETE FROM lexeme WHERE key NOT IN (SELECT key FROM keep_keys)")
            bootstrap.execute(
                """
                CREATE TABLE boot_scope (
                  scope       TEXT NOT NULL,
                  lexeme_key  TEXT NOT NULL REFERENCES lexeme(key) ON DELETE CASCADE,
                  PRIMARY KEY (scope, lexeme_key)
                )
                """
            )
            bootstrap.executemany(
                "INSERT INTO boot_scope (scope, lexeme_key) VALUES (?, ?)",
                [
                    (scope, key)
                    for scope, keys in scopes.items()
                    for key in keys
                ],
            )
            bootstrap.commit()
            bootstrap.execute("PRAGMA foreign_keys = ON")
            bootstrap.execute("VACUUM")
            _assert_dictionary(bootstrap, "bootstrap dictionary")

            for scope, keys in scopes.items():
                if len(keys) != BOOTSTRAP_WORDS_PER_SCOPE:
                    raise RuntimeError(
                        f"bootstrap scope {scope} has {len(keys)} words, "
                        f"expected {BOOTSTRAP_WORDS_PER_SCOPE}"
                    )
            bootstrap_bytes = bootstrap_path.read_bytes()
        finally:
            bootstrap.close()
            runtime.close()

        _write_gzip(BOOTSTRAP_GZ, bootstrap_bytes)
    finally:
        for temp_path in (runtime_path, bootstrap_path):
            try:
                temp_path.unlink()
            except FileNotFoundError:
                pass

    summary = {
        "runtime_source_bytes": len(runtime_bytes),
        "runtime_gzip_bytes": RUNTIME_GZ.stat().st_size,
        "bootstrap_source_bytes": len(bootstrap_bytes),
        "bootstrap_gzip_bytes": BOOTSTRAP_GZ.stat().st_size,
    }
    print(
        "[runtime] "
        f"dict.runtime.sqlite.gz {summary['runtime_gzip_bytes'] / 1024 / 1024:.2f} MB; "
        f"dict.bootstrap.sqlite.gz {summary['bootstrap_gzip_bytes'] / 1024:.0f} KB"
    )
    return summary


def main() -> None:
    build_runtime_assets()


if __name__ == "__main__":
    main()
