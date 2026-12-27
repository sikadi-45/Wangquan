"""Shared source-data helpers for the offline dictionary pipeline.

Only Python's standard library is used. The product itself never touches the
large ECDICT / kaikki source files; it reads the generated app/data/dict.sqlite.
"""

from __future__ import annotations

import re
import sqlite3
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parent.parent
ECDICT_DB = ROOT / "stardict.db"
KAIKKI_JSONL = ROOT / "kaikki.org-dictionary-English.jsonl"
CACHE_DIR = ROOT / ".pipeline-cache"
KAIKKI_CACHE = CACHE_DIR / "kaikki_records.jsonl"
CANDIDATES_CACHE = CACHE_DIR / "candidates.json"

# The expanded deck uses every single-word, exam-tagged ECDICT content entry
# (CET4/CET6/IELTS/TOEFL/GRE/GK/KY), ordered by frequency.  The selection step
# then applies kaikki quality gates and takes the best 8,000 words; 600 tasks a
# day needs a deck of this order of magnitude.
CANDIDATE_LIMIT = 22000
SELECT_COUNT = 8000
SELECT_START_INDEX = 200
# Beyond exam-tagged entries, include the top-frequency general vocabulary so
# the 8,000-word bank has enough entries that pass the kaikki quality gates.
FREQUENCY_UNION_CUTOFF = 25000

POS_PRIORITY = ("noun", "verb", "adj", "adv")
POS_TO_SHORT = {
    "noun": "n",
    "verb": "v",
    "adj": "adj",
    "adv": "adv",
}

# A small, deliberately conservative screen so the demo word list stays
# classroom-friendly. It is applied to ECDICT's Chinese glosses only.
_UNSUITABLE = re.compile(
    r"性交|性行为|性欲|性器官|妓|阴茎|阴道|强奸|色情|淫|粗俗|俚语|脏话|"
    r"屁|屎|屌|妈的|白痴|蠢货|种族主义|辱骂|亵渎",
    re.IGNORECASE,
)
_CONTENT_POS = re.compile(r"^(n|v|vt|vi|a|adj|ad|adv)\.", re.IGNORECASE)
_LINE_PREFIX = re.compile(r"^\s*([a-z]+)\.\s*(.*)$", re.IGNORECASE)

# Ultra-basic function words that happen to carry a content POS somewhere in
# ECDICT.  A 600/day sprint deck should spend its budget on vocabulary, not on
# "the/with/they".
_BASIC_FUNCTION_WORDS = {
    "about", "after", "also", "although", "because", "before", "being", "between",
    "could", "does", "doing", "done", "down", "during", "each", "from", "have",
    "having", "here", "hers", "into", "itself", "just", "many", "might", "more",
    "most", "much", "must", "only", "other", "ours", "over", "same", "shall",
    "should", "some", "such", "than", "that", "their", "theirs", "them", "then",
    "there", "these", "they", "this", "those", "through", "under", "until",
    "very", "were", "what", "when", "where", "which", "while", "whom", "whose",
    "will", "with", "would", "your", "yours",
}

POS_LONG_TO_SHORT = {
    "n": "n",
    "noun": "n",
    "v": "v",
    "vt": "v",
    "vi": "v",
    "verb": "v",
    "a": "adj",
    "adj": "adj",
    "adjective": "adj",
    "s": "adj",  # WordNet adjective satellite
    "ad": "adv",
    "adv": "adv",
    "adverb": "adv",
    "r": "adv",
    "prep": "prep",
    "conj": "conj",
    "pron": "pron",
    "num": "num",
    "intj": "intj",
    "art": "art",
    "aux": "aux",
}

LANG_NAMES = {
    "en": "英语",
    "enm": "中古英语",
    "ang": "古英语",
    "fro": "古法语",
    "frm": "中古法语",
    "fr": "法语",
    "xno": "盎格鲁-诺曼语",
    "sco": "苏格兰语",
    "ga": "爱尔兰语",
    "cy": "威尔士语",
    "cel-pro": "原始凯尔特语",
    "la": "拉丁语",
    "la-med": "中世纪拉丁语",
    "la-new": "新拉丁语",
    "la-vul": "通俗拉丁语",
    "la-lat": "晚期拉丁语",
    "la-eme": "早期现代拉丁语",
    "LL.": "晚期拉丁语",
    "it": "意大利语",
    "es": "西班牙语",
    "pt": "葡萄牙语",
    "de": "德语",
    "nl": "荷兰语",
    "dum": "中古荷兰语",
    "odt": "古荷兰语",
    "non": "古诺尔斯语",
    "grc": "古希腊语",
    "el": "希腊语",
    "sga": "古爱尔兰语",
    "cel-gau": "高卢语",
    "frk": "法兰克语",
    "roa-oit": "古意大利语",
    "gem-pro": "原始日耳曼语",
    "gem": "日耳曼语（未细分）",
    "gmw-pro": "原始西日耳曼语",
    "ine-pro": "原始印欧语",
    "itc-pro": "原始意大利语",
    "itc-ola": "古拉丁语",
    "la-cla": "古典拉丁语",
    "la-ecc": "教会拉丁语",
    "la-ren": "文艺复兴拉丁语",
    "gml": "中古低地德语",
    "gmh": "中古高地德语",
    "goh": "古高地德语",
    "osx": "古撒克逊语",
    "nds": "低地德语",
    "pro": "古普罗旺斯语",
    "fa-cls": "古典波斯语",
    "ota": "奥斯曼土耳其语",
    "egy": "古埃及语",
    "egx-dem": "世俗埃及语",
    "grc-koi": "通用希腊语",
    "gkm": "拜占庭希腊语",
    "grk-pro": "原始希腊语",
    "ira-pro": "原始伊朗语",
    "iir-pro": "原始印度-伊朗语",
    "sla-pro": "原始斯拉夫语",
    "sem-pro": "原始闪米特语",
    "trk-pro": "原始突厥语",
    "awd-pro": "原始阿拉瓦克语",
    "gd": "苏格兰盖尔语",
    "tnq": "泰诺语",
    "hi": "印地语",
    "pal": "中古波斯语",
    "oc": "奥克语",
    "ms": "马来语",
    "got": "哥特语",
    "no": "挪威语",
    "osp": "古西班牙语",
    "akk": "阿卡德语",
    "peo": "古波斯语",
    "af": "南非荷兰语",
    "mul": "多语言混合来源",
    "arc": "亚拉姆语",
    "sv": "瑞典语",
    "ta": "泰米尔语",
    "nci": "古典纳瓦特尔语",
    "vls": "西弗拉芒语",
    "ca": "加泰罗尼亚语",
    "gmq-osw": "古瑞典语",
    "da": "丹麦语",
    "yi": "意第绪语",
    "mga": "中古爱尔兰语",
    "hbo": "圣经希伯来语",
    "ur": "乌尔都语",
    "eu": "巴斯克语",
    "sh": "塞尔维亚-克罗地亚语",
    "ml": "马拉雅拉姆语",
    "pl": "波兰语",
    "nrf": "诺曼语",
    "tpw": "古图皮语",
    "ru": "俄语",
    "ar": "阿拉伯语",
    "fa": "波斯语",
    "he": "希伯来语",
    "sa": "梵语",
    "ja": "日语",
    "zh": "汉语",
    "ML.": "中世纪拉丁语",
}


def normalize_pos(pos: str | None) -> str | None:
    """Map a kaikki part-of-speech label to the compact POS used in keys."""
    if not pos:
        return None
    return POS_TO_SHORT.get(pos.strip().lower(), pos.strip().lower())


def cn_pos_from_translation(translation: str) -> str | None:
    """Read the first part-of-speech abbreviation from an ECDICT translation."""
    first = (translation or "").strip().lower()
    if first.startswith(("vt.", "vi.", "v.")):
        return "v"
    if first.startswith(("n.",)):
        return "n"
    if first.startswith(("adj.", "a.")):
        return "adj"
    if first.startswith(("adv.", "ad.")):
        return "adv"
    return None


def parse_ecdict_zh_lines(translation: str) -> list[dict[str, Any]]:
    """Parse lines such as ``vt. 决定, 整理`` into weighted POS groups."""
    lines: list[dict[str, Any]] = []
    for index, raw_line in enumerate((translation or "").splitlines()):
        match = _LINE_PREFIX.match(raw_line)
        if not match:
            continue
        pos = POS_LONG_TO_SHORT.get(match.group(1).lower())
        if not pos or pos not in {"n", "v", "adj", "adv"}:
            continue
        body = match.group(2)
        # Domain labels like [计] are useful, but should barely affect which
        # part of speech is the card's primary sense.
        domain_only = False
        domain_stripped = re.sub(r"\[[^\]]*\]", "", body).strip(" ,，;；")
        if not domain_stripped:
            domain_only = True
        terms = [t.strip() for t in re.split(r"[,，;；]", domain_stripped) if t.strip()]
        weight = (0.15 if domain_only else float(max(1, len(terms))))
        if index == 0:
            weight += 1.25
        lines.append(
            {
                "raw_pos": match.group(1),
                "pos": pos,
                "text": raw_line.strip(),
                "terms": terms,
                "weight": weight,
                "first": index == 0,
            }
        )
    return lines


def ecdict_pos_weights(translation: str) -> dict[str, float]:
    weights: dict[str, float] = {}
    for line in parse_ecdict_zh_lines(translation):
        weights[line["pos"]] = weights.get(line["pos"], 0.0) + line["weight"]
    return weights


def primary_pos_from_translation(translation: str) -> str | None:
    """Choose the likely main POS by how many senses ECDICT lists for each.

    Simply taking the first abbreviation picks rare senses for words like
    ``settle`` (ECDICT happens to list an archaic noun bench first).  Counting
    listed senses is a better heuristic for a learner-facing card and keeps
    the meaning, examples and etymology on the same sense.
    """
    weights = ecdict_pos_weights(translation)
    if not weights:
        return cn_pos_from_translation(translation)
    order = list(weights)
    return max(order, key=lambda pos: (weights[pos], -order.index(pos)))


def translation_lines_for_pos(translation: str, pos: str) -> list[str]:
    lines = [line["text"] for line in parse_ecdict_zh_lines(translation) if line["pos"] == pos]
    return lines or [line.strip() for line in (translation or "").splitlines() if line.strip()][:4]


def ecdict_definition_lines_for_pos(definition: str, pos: str, limit: int = 2) -> list[str]:
    result: list[str] = []
    for raw_line in (definition or "").splitlines():
        match = _LINE_PREFIX.match(raw_line)
        if not match:
            continue
        mapped = POS_LONG_TO_SHORT.get(match.group(1).lower())
        if mapped == pos or (pos == "v" and mapped == "v") or (pos == "adj" and mapped == "adj"):
            result.append(match.group(2).strip())
            if len(result) >= limit:
                break
    return result


def load_ecdict_candidates(limit: int = CANDIDATE_LIMIT) -> list[dict[str, Any]]:
    """Return classroom-friendly exam-tagged content words in frequency order.

    ECDICT's ``frq`` and ``bnc`` columns are rank-style values (smaller = more
    frequent).  ECDICT leaves ``frq`` empty for some words, so BNC rank is used
    as a documented fallback.  The resulting ``rank`` is 1-based within the
    filtered content-word pool and is what selection uses.
    """
    if not ECDICT_DB.exists():
        raise FileNotFoundError(f"ECDICT database not found: {ECDICT_DB}")

    con = sqlite3.connect(f"file:{ECDICT_DB}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    try:
        rows = con.execute(
            """
            SELECT word, phonetic, translation, definition, tag, bnc, frq,
                   collins, oxford, exchange
            FROM stardict
            WHERE lower(word) = word
              AND word NOT GLOB '*[^a-z]*'
              AND length(word) BETWEEN 4 AND 16
              AND (
                tag LIKE '%cet4%' OR tag LIKE '%cet6%' OR tag LIKE '%ielts%'
                OR tag LIKE '%toefl%' OR tag LIKE '%gre%' OR tag LIKE '%gk%'
                OR tag LIKE '%ky%'
                OR (CASE WHEN frq > 0 THEN frq ELSE bnc + 100000 END) <= 25000
              )
              AND translation IS NOT NULL AND translation <> ''
              AND definition IS NOT NULL AND definition <> ''
              AND bnc > 0
            ORDER BY CASE WHEN frq > 0 THEN frq ELSE bnc + 100000 END
            """
        ).fetchall()
    finally:
        con.close()

    candidates: list[dict[str, Any]] = []
    seen_words: set[str] = set()
    for row in rows:
        word = row["word"]
        if word in seen_words or word in _BASIC_FUNCTION_WORDS:
            continue
        translation = (row["translation"] or "").strip()
        definition = (row["definition"] or "").strip()
        if not _CONTENT_POS.match(translation):
            continue
        if _UNSUITABLE.search(translation) or _UNSUITABLE.search(definition):
            continue
        frequency = int(row["frq"]) if row["frq"] and row["frq"] > 0 else int(row["bnc"]) + 100000
        seen_words.add(word)
        candidates.append(
            {
                "word": word,
                "phonetic": (row["phonetic"] or "").strip(),
                "translation": translation,
                "definition": definition,
                "tag": (row["tag"] or "").strip(),
                "bnc": row["bnc"],
                "frq": row["frq"],
                "frequency": frequency,
                "rank": len(candidates) + 1,
            }
        )
        if len(candidates) >= limit:
            break
    return candidates


def iter_kaikki_matches(path: Path = KAIKKI_JSONL):
    """Yield trimmed kaikki records for the cached ECDICT candidate words."""
    import json

    if not CANDIDATES_CACHE.exists():
        raise FileNotFoundError(CANDIDATES_CACHE)
    wanted = {row["word"] for row in json.loads(CANDIDATES_CACHE.read_text(encoding="utf-8"))}
    with path.open("r", encoding="utf-8") as handle:
        for line in handle:
            record = json.loads(line)
            if record.get("lang_code") != "en":
                continue
            word = record.get("word")
            if word not in wanted:
                continue
            yield {
                "word": word,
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
                            {
                                "text": (ex.get("text") or "")[:400],
                                "type": ex.get("type"),
                            }
                            for ex in (s.get("examples") or [])
                            if ex.get("text")
                        ][:20],
                    }
                    for s in (record.get("senses") or [])
                ][:25],
            }
