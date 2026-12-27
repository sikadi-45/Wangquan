"""Offline AI enrichment for modern synchronic English word parts (prompt p2).

Usage (PowerShell):
    $env:OPENAI_API_KEY = "..."                         # process env only
    $env:OPENAI_BASE_URL = "https://api.deepseek.com"   # optional override
    $env:OPENAI_MODEL = "deepseek-flash"                # optional override
    $env:PYTHONIOENCODING = "utf-8"
    $env:PYTHONDONTWRITEBYTECODE = "1"
    python pipeline/enrich_ai.py --only-missing-parts --force --workers 6 --max-tokens 600
    python pipeline/build_dict.py

Scope and guarantees
--------------------
* The target scope is the set of ``select_words()`` entries whose ``parts``
  list is empty.  ``select_words()`` is the source of truth for the final
  deck, so this is exactly the set of lexemes with no dictionary modern
  decomposition after dictionary originals take priority over old AI data.
  ``--only-missing-parts`` is kept for CLI compatibility; the scope is always
  enforced, and cached entries outside that scope are pruned.  A manifest
  produced by this script can therefore never replace a dictionary
  decomposition.
* The manifest's ``items`` contain only words with a usable structural
  decomposition, each with exactly ``parts`` and ``analysis``.  Words with no
  reliable decomposition are listed only in ``no_decomposition_keys``; the app
  labels those locally as "整体词".  No generic AI-written explanation is
  retained for them.  This p2 pipeline has no runtime/user-facing API.
* A model response may return empty parts for a word with no reliable modern
  decomposition; that response is converted into a classification key, not
  stored as AI prose.  Saved structural entries have 2-4 parts and non-empty
  Chinese analysis text of at most 140 characters.
* The API key is read only from the ``OPENAI_API_KEY`` process environment
  variable.  It is never written to disk or printed.
* Items are cached by stable lexeme key.  Cache entries are reused only when
  the manifest has the same prompt version and model and the entry passes the
  full p2 validator.  A failed word is never stored as a success; rerunning the
  command resumes from the last saved progress.
* ``--max-tokens`` is the initial budget.  If the model exhausts it before
  emitting a complete answer (``finish_reason='length'``), that word is retried
  with a doubled budget (up to 8192, or the initial value if larger).
"""

from __future__ import annotations

import argparse
from concurrent.futures import CancelledError, ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import random
import re
import sys
import threading
import time
from typing import Any
import urllib.error
import urllib.request


ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUTPUT = ROOT / "pipeline" / "data" / "ai_enrichment.json"

PROMPT_VERSION = "p2"
WHOLE_WORD_ANALYSIS = "现代英语中作为整体词使用，不作构词拆解。"
DEFAULT_BASE_URL = "https://api.deepseek.com"
DEFAULT_MODEL = "deepseek-flash"
DEFAULT_MAX_TOKENS = 600
MAX_PARTS = 4
MAX_ANALYSIS_CHARS = 140
MAX_MEANING_CHARS = 60
MAX_PART_CHARS = 32
VALID_KINDS = frozenset({"prefix", "root", "suffix", "base"})
WHOLE_WORD_PREFIX = "现代英语中作为整体词使用，不作构词拆解"
SAVE_EVERY = 20
SAVE_SECONDS = 20.0
PRINT_EVERY = 50
MAX_WORKERS = 6

SYSTEM_PROMPT = """你是英语词汇教学数据助手，负责为中国学习者标注现代英语的共时构词。只输出一个 JSON 对象，不要 Markdown、代码围栏或额外解释。

任务：为给定单词返回可靠的现代英语构词拆解（parts）和简短中文说明（analysis）。

输出结构（只允许 parts 和 analysis 两个字段，禁止输出助记、口诀、词源故事或任何其他字段）：
{"parts":[{"part":"re-","kind":"prefix","meaning":"再"},{"part":"view","kind":"root","meaning":"看"}],"analysis":"由 re- + view 构成，表示再看、复习。"}

构词判断（宁缺毋滥）：
1. 只做现代英语中透明、可靠、可直接教学的共时构词。整词意义必须能由各成分按现代英语规则直接说明，且每个成分在现代英语中可识别、可类推。
2. 不要拆的情况：仅靠历史词源或拉丁/希腊词源才能说通；为助记编造的形近、谐音或字母游戏（如 female=fe+male、history=his+story、island=is+land）；语义已不能由成分直接推出的词（如 butterfly、pineapple、breakfast、understand、woman）；只能靠拉丁/希腊语词源还原的粘着词干（如 receive 的 -ceive、reduce 的 -duce、develop 的 -velop、compose 的 -pose、composition 的 -posit、visible 的 -vis、possible 的 -poss、effect 的 -fect，这些词整词不拆）；去掉词缀后剩下的部分即使拼写像现代单词、但意义与整词无关的（如 compose 中的 pose、medical 中的 medic 不能当作现代词基）；仅把词首或词尾字母当成词缀；只能拆出一个碎片；需要超过 4 项或必须遗漏成分才能拆完。
3. 可以拆的情况：能产词缀加可识别的词基（如 un- + happy、re- + view、teach + -er、care + -ful、nation + -al、decide + -ion、un- + believe + -able）；透明的复合词（如 sun + flower、book + case）；现代英语中仍能产、含义清楚且可类推的古典构词成分（如 bio-、geo-、tele-、photo- 作前缀，-logy、-graphy、-scope 作后缀）可各作为一个整体成分，例如 geography = geo- + -graphy、telescope = tele- + -scope，不要把它们再拆成 graph + -y、scope 词根之类的碎片，也不要为了拆分而追溯不透明的词源。如果一个成分本身是已独立的派生词（如 international 中的 national），可以把整个派生词作为一项，不要为了凑数把它拆成不透明的残根。
4. 首要原则：没有把握就返回 "parts": []。宁可少拆，绝不硬拆、不编造。

parts 规则：
- 数组，0–4 项；只能是 0 项或至少 2 项，绝不允许 1 项。各项按单词中的先后顺序排列，按 prefix、root/base、suffix 的次序出现。
- kind 只能是 "prefix"（前缀）、"suffix"（后缀）、"root"（词根/核心构词成分）、"base"（可独立使用的词基/复合成分）。
- prefix 的 part 必须以 "-" 结尾（如 re-、un-、im-），suffix 的 part 必须以 "-" 开头（如 -er、-ness、-ion）；root/base 的 part 不得含 "-"。
- prefix/suffix 使用单词中实际出现的拼写形式（如 impossible 用 im-，happiness 用 -ness，decision 用 -ion）。各成分要能共同解释整个单词，不得遗漏无法解释的部分。
- 至少有一个 root 或 base。base 必须是现代英语中可独立使用、且在本词中保持其常用意义的词；只出现在术语或复合词中的古典结合形式（如 geo-、-scope、-graphy）要带连字符并标为 prefix/suffix，不得写成不带连字符的 base/root。拿不准是否为可靠现代构词时，宁可返回 "parts": []。
- 每项 meaning 用简短中文（不超过 20 个字）说明该成分在此词中的现代含义，不能为空。
- 如果可靠的拆解需要超过 4 项，或无法在 4 项内完整表达，返回 "parts": []。

analysis 规则（必须非空、必须是中文、严格不超过 140 个字符，含标点和英文拼写）：
- 当 parts 非空时：解释现代构词和整词意思，必须逐字写出每个 part 的完整拼写，推荐格式："由 re- + view 构成，表示再看、复习。" 不要讲历史词源，不要写助记口诀。
- 当 parts 为空时：必须以“现代英语中作为整体词使用，不作构词拆解”开头；可在此后接一句简短的整体释义，但不得给出任何成分拆分、不得使用“+”、不得使用“构成/组成”之类的拆解表述、不得讲历史词源。例如："现代英语中作为整体词使用，不作构词拆解。"
- 没有可靠拆解时就返回空数组和上述整体词说明；只输出一个合法 JSON 对象。
"""

_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
_ASCII_WORD_RE = re.compile(r"^[A-Za-z]+$")


class FatalAPIError(Exception):
    """An API error that makes further requests pointless (auth, balance...)."""


class TruncatedResponseError(ValueError):
    """The model ran out of completion tokens before producing a full valid item."""


def has_cjk(text: str) -> bool:
    return bool(_CJK_RE.search(text))


def _collapse_space(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def build_user_prompt(word: str, pos: str, definition: str, retry_hint: str = "") -> str:
    prompt = (
        f"单词：{word}\n"
        f"主要词性：{pos or '未标注'}\n"
        f"常见中文释义：{(definition or '未提供')[:240]}\n"
        "请只返回符合系统要求的 JSON 对象。"
    )
    if retry_hint:
        prompt += f"\n注意：上一次输出没有通过校验（{retry_hint[:240]}）。请修正后重新只输出 JSON。"
    return prompt


def extract_json_object(text: str) -> dict[str, Any]:
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("model response did not contain a JSON object")
    try:
        payload = json.loads(cleaned[start : end + 1])
    except json.JSONDecodeError as exc:
        raise ValueError(f"model response is not valid JSON: {exc.msg}") from exc
    if not isinstance(payload, dict):
        raise ValueError("model response JSON is not an object")
    return payload


def _parse_parts(raw_parts: Any, word: str) -> list[dict[str, str]]:
    if not isinstance(raw_parts, list):
        raise ValueError("'parts' must be an array")
    if len(raw_parts) > MAX_PARTS:
        raise ValueError(f"'parts' must contain at most {MAX_PARTS} entries")

    parts: list[dict[str, str]] = []
    seen: set[str] = set()
    for index, raw in enumerate(raw_parts, start=1):
        if not isinstance(raw, dict):
            raise ValueError(f"parts[{index}] must be an object")
        raw_part = raw.get("part")
        raw_kind = raw.get("kind")
        raw_meaning = raw.get("meaning")
        if not isinstance(raw_part, str) or not isinstance(raw_kind, str):
            raise ValueError(f"parts[{index}] needs string 'part' and 'kind'")
        if not isinstance(raw_meaning, str):
            raise ValueError(f"parts[{index}] needs string 'meaning'")

        kind = raw_kind.strip().lower()
        if kind not in VALID_KINDS:
            raise ValueError(f"parts[{index}] has invalid kind {raw_kind!r}")
        meaning = _collapse_space(raw_meaning)
        if not meaning:
            raise ValueError(f"parts[{index}] meaning is empty")
        if len(meaning) > MAX_MEANING_CHARS:
            raise ValueError(f"parts[{index}] meaning is longer than {MAX_MEANING_CHARS} characters")
        if not has_cjk(meaning):
            raise ValueError(f"parts[{index}] meaning must be Chinese")

        part_text = raw_part.strip()
        if kind == "prefix":
            core = part_text.strip("-").strip()
            if not core or len(core) > MAX_PART_CHARS or not _ASCII_WORD_RE.fullmatch(core):
                raise ValueError(f"parts[{index}] prefix is malformed: {raw_part!r}")
            normalized = core.lower() + "-"
        elif kind == "suffix":
            core = part_text.strip("-").strip()
            if not core or len(core) > MAX_PART_CHARS or not _ASCII_WORD_RE.fullmatch(core):
                raise ValueError(f"parts[{index}] suffix is malformed: {raw_part!r}")
            normalized = "-" + core.lower()
        else:
            if "-" in part_text or not part_text or len(part_text) > MAX_PART_CHARS or not _ASCII_WORD_RE.fullmatch(part_text):
                raise ValueError(f"parts[{index}] root/base must be plain letters without hyphens: {raw_part!r}")
            normalized = part_text.lower()

        folded = normalized.casefold()
        if folded in seen:
            raise ValueError(f"parts[{index}] duplicates {normalized!r}")
        seen.add(folded)
        parts.append({"part": normalized, "kind": kind, "meaning": meaning})

    if len(parts) == 1:
        raise ValueError("a single fragment is not a decomposition; return an empty parts array instead")
    if parts and not any(part["kind"] in {"root", "base"} for part in parts):
        raise ValueError("parts must include at least one root or base")

    if parts:
        stage = 0  # 0: prefixes, 1: roots/bases, 2: suffixes
        for part in parts:
            kind = part["kind"]
            if kind == "prefix":
                if stage > 0:
                    raise ValueError("prefixes must come before roots/bases and suffixes")
            elif kind in {"root", "base"}:
                if stage == 2:
                    raise ValueError("roots/bases must come before suffixes")
                stage = 1
            else:
                stage = 2

        word_lower = word.strip().lower()
        if word_lower:
            first = parts[0]
            last = parts[-1]
            if first["kind"] == "prefix":
                core = first["part"][:-1]
                if not word_lower.startswith(core):
                    raise ValueError(f"prefix {first['part']!r} does not match the start of {word!r}")
            if last["kind"] == "suffix":
                core = last["part"][1:]
                if not word_lower.endswith(core):
                    raise ValueError(f"suffix {last['part']!r} does not match the end of {word!r}")
            combined_length = sum(len(part["part"].strip("-")) for part in parts)
            if abs(combined_length - len(word_lower)) > 3:
                raise ValueError("parts do not plausibly cover the given word")
    return parts


def _validate_analysis(raw_analysis: Any, parts: list[dict[str, str]]) -> str:
    if not isinstance(raw_analysis, str):
        raise ValueError("'analysis' must be a string")
    analysis = _collapse_space(raw_analysis)
    if not analysis:
        raise ValueError("'analysis' must not be empty")
    if not has_cjk(analysis):
        raise ValueError("'analysis' must be written in Chinese")
    if len(analysis) > MAX_ANALYSIS_CHARS:
        raise ValueError(f"'analysis' must be at most {MAX_ANALYSIS_CHARS} characters")

    if parts:
        if analysis.startswith(WHOLE_WORD_PREFIX) or "作为整体词使用" in analysis:
            raise ValueError("analysis treats the word as whole while parts are provided")
        folded_analysis = analysis.casefold()
        for part in parts:
            if part["part"].casefold() not in folded_analysis:
                raise ValueError(f"analysis must cite part {part['part']!r}")
    else:
        if not analysis.startswith(WHOLE_WORD_PREFIX):
            raise ValueError(
                f"analysis with empty parts must start with {WHOLE_WORD_PREFIX!r}"
            )
        if "+" in analysis or "＋" in analysis:
            raise ValueError("analysis with empty parts must not present a decomposition")
        if re.search(r"(?:由|从)[^。；;]{0,40}(?:构成|组成|复合而成|派生)", analysis):
            raise ValueError("analysis with empty parts must not present a decomposition")
        if re.search(r"拆成|拆分为|拆作|可拆为|可分成|拆解为", analysis):
            raise ValueError("analysis with empty parts must not present a decomposition")
    return analysis


def sanitize_enrichment(payload: dict[str, Any], word: str = "") -> dict[str, Any]:
    """Parse and strictly validate one model payload / cached manifest item.

    Raises ``ValueError`` when the payload is not a complete, valid p2 item.
    The returned object has exactly two keys: ``parts`` and ``analysis``.
    """
    if not isinstance(payload, dict):
        raise ValueError("item must be a JSON object")
    if "parts" not in payload:
        raise ValueError("'parts' is missing")
    if "analysis" not in payload:
        raise ValueError("'analysis' is missing")
    parts = _parse_parts(payload.get("parts"), word)
    analysis = _validate_analysis(payload.get("analysis"), parts)
    return {"parts": parts, "analysis": analysis}


def _extract_http_error(error: urllib.error.HTTPError) -> tuple[str, str | None]:
    retry_after: str | None = None
    try:
        retry_after = error.headers.get("Retry-After") if error.headers else None
    except Exception:
        retry_after = None
    detail = ""
    try:
        raw = error.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                err = parsed.get("error")
                if isinstance(err, dict):
                    detail = str(err.get("message") or "")
                elif err:
                    detail = str(err)
                else:
                    detail = raw
            else:
                detail = raw
        except json.JSONDecodeError:
            detail = raw
    except Exception:
        detail = ""
    detail = _collapse_space(detail)[:300]
    return detail, retry_after


def _is_fatal_http(status: int, detail: str) -> bool:
    if status in {401, 402, 403, 404}:
        return True
    if status == 400:
        lowered = detail.lower()
        return any(
            marker in lowered
            for marker in (
                "invalid api key",
                "incorrect api key",
                "authentication",
                "model not exist",
                "model not found",
                "insufficient balance",
            )
        )
    return False


def _retry_delay(attempt: int, retry_after: str | None) -> float:
    base = min(30.0, 2.0 * (2 ** (attempt - 1)))
    if retry_after:
        try:
            base = max(base, min(120.0, float(retry_after.strip())))
        except ValueError:
            pass
    return base + random.uniform(0.0, 0.6)


def call_chat_completion(
    *,
    base_url: str,
    model: str,
    api_key: str,
    word: str,
    pos: str,
    definition: str,
    max_tokens: int,
    timeout: int,
    retry_hint: str = "",
) -> dict[str, Any]:
    url = base_url.rstrip("/") + "/chat/completions"
    body = {
        "model": model,
        "temperature": 0.2,
        "max_tokens": max_tokens,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": build_user_prompt(word, pos, definition, retry_hint)},
        ],
    }
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Authorization": f"Bearer {api_key}",
            "User-Agent": "word-origin-pipeline/p2",
        },
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        envelope = json.loads(response.read().decode("utf-8"))
    if not isinstance(envelope, dict):
        raise ValueError("API response is not a JSON object")
    choices = envelope.get("choices")
    if not isinstance(choices, list) or not choices:
        detail = ""
        err = envelope.get("error")
        if isinstance(err, dict):
            detail = str(err.get("message") or "")[:200]
        raise ValueError("API response contains no choices" + (f": {detail}" if detail else ""))
    choice = choices[0] if isinstance(choices[0], dict) else {}
    message = choice.get("message") if isinstance(choice.get("message"), dict) else {}
    content = message.get("content")
    finish_reason = choice.get("finish_reason")
    if not isinstance(content, str) or not content.strip():
        if finish_reason == "length":
            raise TruncatedResponseError("API response was truncated at max_tokens (finish_reason='length')")
        raise ValueError(
            f"API response message is empty (finish_reason={finish_reason!r})"
        )
    try:
        payload = extract_json_object(content)
        return sanitize_enrichment(payload, word)
    except ValueError as exc:
        if finish_reason == "length":
            raise TruncatedResponseError(f"API response was truncated at max_tokens: {exc}") from exc
        raise


def load_targets(keys_filter: set[str] | None) -> list[dict[str, Any]]:
    """Return ``select_words()`` entries whose dictionary ``parts`` are empty."""
    pipeline_dir = str(Path(__file__).resolve().parent)
    if pipeline_dir not in sys.path:
        sys.path.insert(0, pipeline_dir)
    from select_words import select_words

    entries, _selection = select_words(verbose=False)
    targets: list[dict[str, Any]] = []
    for entry in entries:
        if entry.get("parts"):
            continue
        key = str(entry.get("key") or "")
        if not key or (keys_filter and key not in keys_filter):
            continue
        targets.append(
            {
                "key": key,
                "word": str(entry.get("word") or ""),
                "pos": str(entry.get("pos") or ""),
                "definition": str(entry.get("definition_cn") or ""),
            }
        )
    return targets


def _load_existing_manifest(path: Path) -> dict[str, Any] | None:
    if not path.exists():
        return None
    try:
        payload = json.loads(path.read_text(encoding="utf-8-sig"))
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise ValueError(f"existing manifest is not valid UTF-8 JSON: {path}: {exc}") from exc
    if not isinstance(payload, dict) or not isinstance(payload.get("items"), dict):
        raise ValueError(f"existing manifest must be an object with an 'items' object: {path}")
    return payload


def _read_cache(
    existing: dict[str, Any] | None,
    *,
    model: str,
    eligible_targets: list[dict[str, Any]],
) -> tuple[dict[str, Any], int]:
    """Reuse only validated p2 entries for currently eligible target words."""
    if not existing:
        return {}, 0
    if existing.get("prompt_version") != PROMPT_VERSION or existing.get("model") != model:
        return {}, 0
    words = {target["key"]: target["word"] for target in eligible_targets}
    items: dict[str, Any] = {}
    discarded = 0
    for key, raw in existing["items"].items():
        word = words.get(key)
        if word is None:
            discarded += 1
            continue
        try:
            item = sanitize_enrichment(raw, word)
            if not isinstance(raw, dict) or set(raw) != {"parts", "analysis"} or item != raw:
                raise ValueError("cached item is not in canonical p2 form")
        except ValueError:
            discarded += 1
            continue
        items[key] = item
    # The clean manifest keeps no-decomposition words as a key list so the app
    # can render its own local "整体词" badge.  Rehydrate them as an internal
    # cache entry so a rerun does not pay to ask the API about them again.
    for raw_key in existing.get("no_decomposition_keys") or []:
        if not isinstance(raw_key, str):
            discarded += 1
            continue
        key = raw_key
        if key not in words or key in items:
            discarded += 1
            continue
        items[key] = {"parts": [], "analysis": WHOLE_WORD_ANALYSIS}
    return items, discarded


def main() -> int:
    parser = argparse.ArgumentParser(
        description="AI-enrich missing modern word parts (prompt p2, offline batch tool)."
    )
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--limit", type=int, default=0, help="process at most N words (0 = all)")
    parser.add_argument("--force", action="store_true", help="regenerate selected cached items")
    parser.add_argument(
        "--only-missing-parts",
        action="store_true",
        help="compatibility flag; p2 always targets select_words() entries with no dictionary parts",
    )
    parser.add_argument("--keys", default="", help="comma-separated lexeme keys to process")
    parser.add_argument(
        "--workers", type=int, default=4, help=f"concurrent API requests (clamped to 1-{MAX_WORKERS})"
    )
    parser.add_argument(
        "--max-tokens",
        type=int,
        default=DEFAULT_MAX_TOKENS,
        help="initial completion token budget per word (doubled up to 8192 after a length truncation)",
    )
    parser.add_argument(
        "--retries",
        type=int,
        default=5,
        help="retries per word after the first attempt on transient/validation errors (default 5)",
    )
    parser.add_argument("--timeout", type=int, default=90, help="per-request timeout in seconds")
    parser.add_argument("--dry-run", action="store_true", help="show the plan/prompt and exit; no network or disk write")
    args = parser.parse_args()

    if args.max_tokens < 100:
        parser.error("--max-tokens must be at least 100")
    if args.timeout < 5:
        parser.error("--timeout must be at least 5 seconds")
    retries = max(0, min(20, int(args.retries)))
    requested_workers = int(args.workers)
    workers = max(1, min(MAX_WORKERS, requested_workers))
    total_attempts = retries + 1

    base_url = (os.environ.get("OPENAI_BASE_URL") or DEFAULT_BASE_URL).strip().rstrip("/")
    model = (os.environ.get("OPENAI_MODEL") or DEFAULT_MODEL).strip()
    keys_filter = {key.strip() for key in args.keys.split(",") if key.strip()} or None

    try:
        eligible_targets = load_targets(None)
        targets = (
            [target for target in eligible_targets if target["key"] in keys_filter]
            if keys_filter
            else eligible_targets
        )
    except (FileNotFoundError, RuntimeError, ImportError) as exc:
        print(f"[ai] cannot load targets: {exc}", file=sys.stderr)
        return 1
    if args.limit and args.limit > 0:
        targets = targets[: args.limit]

    if not targets:
        print(
            "[ai] no target words. p2 only processes select_words() entries whose dictionary "
            "parts are empty (check --keys; words with dictionary parts are never sent to AI)."
        )
        return 0

    if args.dry_run:
        sample = targets[0]
        print("[ai] dry run; no network call and no file write.")
        print(
            f"[ai] prompt_version={PROMPT_VERSION} model={model} base_url={base_url} "
            f"eligible={len(eligible_targets)} selected={len(targets)}"
        )
        print("[ai] system prompt chars:", len(SYSTEM_PROMPT))
        print(
            "[ai] sample user prompt:\n"
            + build_user_prompt(sample["word"], sample["pos"], sample["definition"])
        )
        sample_keys = ", ".join(target["key"] for target in targets[:8])
        print(f"[ai] would process {len(targets)} words: {sample_keys}{' ...' if len(targets) > 8 else ''}")
        return 0

    api_key = os.environ.get("OPENAI_API_KEY") or ""
    if not api_key.strip():
        print(
            "[ai] OPENAI_API_KEY is not set in the process environment. No API call was made and "
            "nothing was written. Use --dry-run to inspect the prompts without a key.",
            file=sys.stderr,
        )
        return 2
    api_key = api_key.strip()

    try:
        existing = _load_existing_manifest(args.output)
    except ValueError as exc:
        print(f"[ai] {exc}", file=sys.stderr)
        return 1
    if existing and (
        existing.get("prompt_version") != PROMPT_VERSION or existing.get("model") != model
    ):
        print(
            f"[ai] ignoring existing cache with prompt_version={existing.get('prompt_version')!r}, "
            f"model={existing.get('model')!r}; p2 requires {PROMPT_VERSION!r} / {model!r}."
        )
    items, discarded = _read_cache(existing, model=model, eligible_targets=eligible_targets)
    if discarded:
        print(f"[ai] discarded {discarded} stale/invalid/non-target cache entries.")

    output_path: Path = args.output

    def save_progress() -> None:
        structured = {
            key: item
            for key, item in items.items()
            if isinstance(item, dict) and item.get("parts")
        }
        no_decomposition_keys = sorted(
            key
            for key, item in items.items()
            if not (isinstance(item, dict) and item.get("parts"))
        )
        with_parts = len(structured)
        total_parts = sum(len(item["parts"]) for item in structured.values())
        payload = {
            "prompt_version": PROMPT_VERSION,
            "model": model,
            "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "target_scope": "select_words entries without modern parts",
            "target_count": len(eligible_targets),
            "cached_count": len(items),
            "with_parts": with_parts,
            "no_decomposition_count": len(no_decomposition_keys),
            "total_parts": total_parts,
            "items": structured,
            "no_decomposition_keys": no_decomposition_keys,
            "postprocess": "无结构拆解的 AI analysis 文本不写入 manifest；只保留分类键，应用将后者直接标注为整体词。",
        }
        output_path.parent.mkdir(parents=True, exist_ok=True)
        temp = output_path.with_name(output_path.name + f".{os.getpid()}.tmp")
        try:
            temp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            temp.replace(output_path)
        finally:
            if temp.exists():
                temp.unlink()

    pending = [target for target in targets if args.force or target["key"] not in items]
    if args.force:
        regenerating = sum(1 for target in pending if target["key"] in items)
        if regenerating:
            print(f"[ai] --force selected: {regenerating} cached target words will be regenerated.")
    save_progress()  # persist the cleaned p2 scope/cache before any network work
    if requested_workers != workers:
        print(f"[ai] workers clamped from {requested_workers} to {workers}.")
    if not pending:
        missing = [target["key"] for target in targets if target["key"] not in items]
        print(f"[ai] all {len(targets)} requested words are already cached in {output_path}")
        if missing:
            print(f"[ai] missing cached items: {len(missing)}", file=sys.stderr)
            return 1
        return 0

    print(
        f"[ai] p2 generating {len(pending)} words with {model} @ {base_url} "
        f"(workers={workers}, max_tokens={args.max_tokens}, attempts={total_attempts}, "
        f"cached={len(items)}, targets={len(targets)}, eligible={len(eligible_targets)})",
        flush=True,
    )

    stop_event = threading.Event()

    def fetch_one(target: dict[str, Any]) -> tuple[str, dict[str, Any] | None, str, bool, bool]:
        """Return (key, item, error, fatal, aborted)."""
        key = target["key"]
        last_error = ""
        hint = ""
        token_budget = args.max_tokens
        token_cap = max(args.max_tokens, 8192)
        for attempt in range(1, total_attempts + 1):
            if stop_event.is_set():
                return key, None, "aborted after a fatal run-level error", False, True
            try:
                result = call_chat_completion(
                    base_url=base_url,
                    model=model,
                    api_key=api_key,
                    word=target["word"],
                    pos=target["pos"],
                    definition=target["definition"],
                    max_tokens=token_budget,
                    timeout=args.timeout,
                    retry_hint=hint,
                )
                return key, result, "", False, False
            except TruncatedResponseError as error:
                last_error = _collapse_space(f"{type(error).__name__}: {error}")[:300]
                hint = "上一次输出因长度上限被截断。请直接输出最终的 JSON 对象，不要输出任何额外文字。"
                if attempt < total_attempts:
                    expanded = min(token_cap, token_budget * 2)
                    if expanded > token_budget:
                        print(
                            f"[ai] {key} hit max_tokens={token_budget}; retrying with {expanded}",
                            flush=True,
                        )
                        token_budget = expanded
                    delay = 0.5
                else:
                    delay = 0.0
            except urllib.error.HTTPError as error:
                detail, retry_after = _extract_http_error(error)
                last_error = f"HTTP {error.code}" + (f": {detail}" if detail else "")
                hint = last_error
                if _is_fatal_http(error.code, detail):
                    return key, None, last_error, True, False
                if error.code in {400, 405, 413, 422}:
                    return key, None, last_error, False, False
                if attempt < total_attempts:
                    delay = _retry_delay(attempt, retry_after)
                else:
                    delay = 0.0
            except FatalAPIError as error:
                return key, None, str(error)[:300], True, False
            except Exception as error:  # network, JSON or strict-validation failure: retry
                last_error = _collapse_space(f"{type(error).__name__}: {error}")[:300]
                hint = last_error
                if attempt < total_attempts:
                    delay = _retry_delay(attempt, None)
                else:
                    delay = 0.0
            if attempt < total_attempts:
                if stop_event.wait(delay):
                    return key, None, "aborted after a fatal run-level error", False, True
        return key, None, last_error or "retries exhausted", False, False

    def log_progress(completed_count: int, ok: int, failed: int, aborted: int, started: float, last_key: str) -> None:
        elapsed = max(0.001, time.monotonic() - started)
        rate = completed_count / elapsed
        remaining = max(0, len(pending) - completed_count)
        eta = remaining / rate if rate > 0 else 0.0
        print(
            f"[ai] {completed_count}/{len(pending)} done, ok={ok}, failed={failed}, aborted={aborted}, "
            f"cached_total={len(items)}, rate={rate:.2f}/s, eta={eta/60:.1f}min, last={last_key}",
            flush=True,
        )

    generated = 0
    failed = 0
    aborted = 0
    completed = 0
    fatal_message: str | None = None
    interrupted = False
    started = time.monotonic()
    last_save = started
    last_print = started

    executor = ThreadPoolExecutor(max_workers=workers)
    futures = [executor.submit(fetch_one, target) for target in pending]
    try:
        for future in as_completed(futures):
            try:
                key, result, error_message, fatal, was_aborted = future.result()
            except CancelledError:
                aborted += 1
                continue
            completed += 1
            if result is not None:
                items[key] = result
                generated += 1
            elif fatal:
                failed += 1
                fatal_message = error_message
                stop_event.set()
                print(f"[ai] BLOCKED at {key}: {error_message}", flush=True)
                for queued in futures:
                    queued.cancel()
            elif was_aborted:
                aborted += 1
            else:
                failed += 1
                if args.force:
                    items.pop(key, None)
                print(f"[ai] failed {key}: {error_message}", flush=True)

            now = time.monotonic()
            if completed % SAVE_EVERY == 0 or now - last_save >= SAVE_SECONDS:
                save_progress()
                last_save = now
            if (
                completed % PRINT_EVERY == 0
                or completed == len(pending)
                or result is None
                or now - last_print >= 60.0
            ):
                log_progress(completed, generated, failed, aborted, started, key)
                last_print = now
    except KeyboardInterrupt:
        interrupted = True
        stop_event.set()
        print("\n[ai] interrupted by user; cancelling queued work and saving progress...", flush=True)
        for queued in futures:
            queued.cancel()
    finally:
        executor.shutdown(wait=True, cancel_futures=True)
        save_progress()

    missing_targets = [target["key"] for target in targets if target["key"] not in items]
    elapsed = time.monotonic() - started
    print(
        f"[ai] done: generated={generated}, failed={failed}, aborted={aborted}, "
        f"missing_selected={len(missing_targets)}, cached_total={len(items)} (eligible={len(eligible_targets)}), "
        f"elapsed={elapsed/60:.1f}min -> {output_path}",
        flush=True,
    )
    if fatal_message:
        print(
            f"[ai] run stopped by a fatal API error: {fatal_message}. "
            "Progress was saved; fix the key/balance/endpoint and rerun to resume.",
            file=sys.stderr,
        )
    if missing_targets:
        print(
            "[ai] not all selected words succeeded; failed or unprocessed words were NOT written as successes. "
            "Rerun the same command to resume.",
            file=sys.stderr,
        )
    if interrupted:
        return 130
    return 0 if not missing_targets and failed == 0 and aborted == 0 and not fatal_message else 1


if __name__ == "__main__":
    sys.exit(main())
