"""Summaries (生總結): per policy ``short_summary`` + ``full_summary``, layered when evidence is long.

A policy has no body of its own; its **evidence** is its linked sources' Markdown (official text). The
free tier caps one Gemma request at ~14k input tokens, so summaries are built in layers:

1. **Fits one request** (most 行政院重要政策): the policy summary is written straight from the official
   text — the most faithful path.
2. **Too long**: each source is summarized on its own (``source_ai_summary``); a source too long for one
   request is cut into sections on paragraph boundaries, each section summarized, and the section
   summaries merged. The policy summary is then written from its sources' summaries.

Every Gemma call is memoized in ``summary_cache`` by the hash of prompt version + input, so a long run
is resumable and identical inputs (a 草案版 and 核定版 sharing a ministry PDF) are paid once. A policy
whose evidence is unchanged (``summary_input_hash``) is skipped.

**Fidelity** (the DB records official claims): prompts forbid outside knowledge, require numbers and
names exactly as written, and keep targets distinct from achieved results. A deterministic **number
check** then requires every number in a summary to appear in the official source text; on a miss
Gemma gets one retry naming the numbers, and anything still unmatched is **stored as
``unverified``** for review — flagged, never hidden, never dropped. AI text never touches the
crawler's official ``source.summary``.

``plan`` prices a run (calls, tokens, hours on the free tier) without calling Gemma — ``--dry-run``.
"""

from __future__ import annotations

import hashlib
import math
import re
import sys
import unicodedata
from dataclasses import dataclass, field
from typing import Callable

import httpx
import psycopg

from pipeline import gemma
from pipeline.chunk import _BLANK_LINE, _hard_split

PROMPT_VERSION = "v1"
PIECE_CHARS = 15_000  # one section per request: ~11.5k tokens + prompt, under the per-request budget

RULES = """規則：
1. 只能使用下方文字中的資訊，不得加入外部知識、推測、評價或建議。
2. 數字、金額、日期、年度、比例、機關與計畫名稱必須與原文完全一致，不得換算、加總或四捨五入。
3. 清楚區分「計畫／目標／預計」與「已完成的成果」，不可把目標寫成成果。
4. 使用繁體中文（臺灣用語），語氣中立。
5. 原文沒有的資訊就不要寫；寧可省略，也不要猜。"""

SECTION_PROMPT = """你在整理政府官方文件。以下是一份文件中的一個段落區塊，請條列摘要其中的重點（政策目標、措施、對象、數字、期程），300 字以內。

{rules}
{note}
文件區塊：
{text}"""

SOURCE_PROMPT = """你在整理政府官方文件。請摘要以下文件（或同一文件各區塊的摘要），說明它的主題、主要措施與重要數字，400 字以內。

{rules}
{note}
文件：
{text}"""

POLICY_PROMPT = """你在為一項政府政策撰寫摘要。以下是這項政策的官方資料（或各份資料的摘要），每份以【來源】標示。

請輸出兩段，格式必須完全如下：
<short>一句話說明這項政策是什麼、為了誰，40 字以內</short>
<full>這項政策的摘要：目的、主要措施、對象、重要數字與期程，300 字以內</full>

{rules}
{note}
政策名稱：{name}

資料：
{text}"""

_TAGS = re.compile(r"<short>(.*?)</short>\s*<full>(.*?)</full>", re.S)
_NUMBER = re.compile(r"\d+(?:\.\d+)?")


def _normalize(text: str) -> str:
    """NFKC (full-width digits → ASCII) and drop thousands separators, so 1,400 == 1400 == １４００."""

    text = unicodedata.normalize("NFKC", text)
    return re.sub(r"(?<=\d),(?=\d{3})", "", text)


def numbers(text: str) -> set[str]:
    return set(_NUMBER.findall(_normalize(text)))


def unverified_numbers(summary: str, evidence: str) -> list[str]:
    """Numbers in ``summary`` that never appear in the official ``evidence`` (sorted, for review)."""

    return sorted(numbers(summary) - numbers(evidence), key=lambda n: (len(n), n))


def split_text(text: str, max_chars: int = PIECE_CHARS) -> list[str]:
    """Cut text into pieces ≤ ``max_chars`` on paragraph boundaries (an over-long block on sentences)."""

    pieces: list[str] = []
    current = ""
    for block in (b.strip() for b in _BLANK_LINE.split(text) if b.strip()):
        parts = _hard_split(block, max_chars) if len(block) > max_chars else [block]
        for part in parts:
            if current and len(current) + len(part) + 2 > max_chars:
                pieces.append(current)
                current = part
            else:
                current = f"{current}\n\n{part}" if current else part
    if current:
        pieces.append(current)
    return pieces


def piece_chars() -> int:
    """Section size: ``PIECE_CHARS``, shrunk if needed so section prompt + section fit one request."""

    overhead = gemma.estimate_tokens(SECTION_PROMPT.format(rules=RULES, note="", text=""))
    fits = int((gemma.MAX_REQUEST_TOKENS - overhead) * gemma.CHARS_PER_TOKEN * 0.95)
    return max(min(PIECE_CHARS, fits), 100)


def _hash(*parts: str) -> str:
    digest = hashlib.sha256()
    for part in (PROMPT_VERSION, *parts):
        digest.update(part.encode("utf-8"))
        digest.update(b"\x00")
    return digest.hexdigest()


@dataclass
class Evidence:
    policy_id: int
    name: str
    group: str  # the crawler source the policy came from (for reporting)
    sources: list[tuple[int, str, str]]  # (source_id, official title, official Markdown)

    @property
    def chars(self) -> int:
        return sum(len(text) for _, _, text in self.sources)

    @property
    def input_hash(self) -> str:
        return _hash("policy", self.name, *(f"{sid}:{_hash(text)}" for sid, _, text in self.sources))

    def labelled(self, bodies: list[str]) -> str:
        return "\n\n".join(f"【來源 {i}：{title}】\n{body}"
                           for i, ((_, title, _), body) in enumerate(zip(self.sources, bodies), 1))


@dataclass
class Summarizer:
    conn: psycopg.Connection
    client: httpx.Client
    commit: bool = True
    calls: int = 0
    cached: int = 0
    models: set[str] = field(default_factory=set)

    # ---- one memoized Gemma call ----

    def _call(self, prompt: str, valid: Callable[[str], bool]) -> str:
        key = _hash(prompt)
        with self.conn.cursor() as cursor:
            cursor.execute("SELECT output, model FROM summary_cache WHERE input_hash = %s", (key,))
            row = cursor.fetchone()
        if row:
            self.cached += 1
            self.models.add(row[1])
            return row[0]
        for _attempt in range(3):
            text, model = gemma.generate_with_model(prompt, self.client)
            self.calls += 1
            if valid(text):
                break
        else:
            raise RuntimeError("Gemma kept returning output in the wrong format")
        with self.conn.cursor() as cursor:
            cursor.execute("INSERT INTO summary_cache (input_hash, output, model) VALUES (%s, %s, %s) "
                           "ON CONFLICT (input_hash) DO NOTHING", (key, text, model))
        if self.commit:
            self.conn.commit()  # each paid call is saved at once: a long run resumes where it stopped
        self.models.add(model)
        return text

    def _reduce(self, text: str, final: Callable[[str], str], valid: Callable[[str], bool], *,
                depth: int = 0) -> str:
        """Summarize ``text`` with ``final``; if it is too long, summarize sections first and recurse."""

        if gemma.estimate_tokens(final(text)) <= gemma.MAX_REQUEST_TOKENS:
            return self._call(final(text), valid)
        if depth > 4:
            raise RuntimeError("summary did not converge")
        sections = [self._call(SECTION_PROMPT.format(rules=RULES, note="", text=piece), _non_empty)
                    for piece in split_text(text, piece_chars())]
        merged = "\n\n".join(f"（第 {i} 部分）\n{s}" for i, s in enumerate(sections, 1))
        return self._reduce(merged, final, valid, depth=depth + 1)

    # ---- source layer ----

    def source_summary(self, source_id: int, text: str) -> str:
        input_hash = _hash("source", text)
        with self.conn.cursor() as cursor:
            cursor.execute("SELECT summary FROM source_ai_summary WHERE source_id = %s AND input_hash = %s",
                           (source_id, input_hash))
            row = cursor.fetchone()
        if row:
            return row[0]
        self.models = set()
        summary, unverified = self._checked(
            lambda note: self._reduce(text, lambda t: SOURCE_PROMPT.format(rules=RULES, note=note, text=t),
                                      _non_empty), text)
        with self.conn.cursor() as cursor:
            cursor.execute(
                """
                INSERT INTO source_ai_summary (source_id, summary, input_hash, model, unverified)
                VALUES (%s, %s, %s, %s, %s)
                ON CONFLICT (source_id) DO UPDATE SET summary = EXCLUDED.summary, input_hash = EXCLUDED.input_hash,
                    model = EXCLUDED.model, unverified = EXCLUDED.unverified, created_at = now()
                """,
                (source_id, summary, input_hash, _model_label(self.models), unverified),
            )
        return summary

    # ---- policy layer ----

    def policy_summary(self, evidence: Evidence) -> dict[str, object]:
        official = "\n\n".join(text for _, _, text in evidence.sources)

        def prompt(note: str, text: str) -> str:
            return POLICY_PROMPT.format(rules=RULES, note=note, name=evidence.name, text=text)

        direct = evidence.labelled([text for _, _, text in evidence.sources])
        if gemma.estimate_tokens(prompt("", direct)) <= gemma.MAX_REQUEST_TOKENS:
            path, body = "direct", direct
        else:
            path = "layered"
            body = evidence.labelled([self.source_summary(sid, text) for sid, _, text in evidence.sources])

        self.models = set()
        output, unverified = self._checked(
            lambda note: self._reduce(body, lambda t: prompt(note, t), _has_tags), official)
        short, full = _TAGS.search(output).groups()
        with self.conn.cursor() as cursor:
            cursor.execute(
                """
                UPDATE policy SET short_summary = %s, full_summary = %s, summary_input_hash = %s,
                    summary_model = %s, summary_unverified = %s
                WHERE id = %s
                """,
                (short.strip(), full.strip(), evidence.input_hash, _model_label(self.models), unverified,
                 evidence.policy_id),
            )
        if self.commit:
            self.conn.commit()
        return {"policy": evidence.policy_id, "path": path, "unverified": unverified}

    def _checked(self, write: Callable[[str], str], official: str) -> tuple[str, list[str]]:
        """Write a summary; if it has numbers absent from the official text, retry once naming them."""

        summary = write("")
        missing = unverified_numbers(summary, official)
        if missing:
            note = ("\n注意：上一版摘要出現了原文沒有的數字：" + "、".join(missing)
                    + "。請只使用原文中確實出現的數字。\n")
            summary = write(note)
            missing = unverified_numbers(summary, official)
        return summary, missing


def _non_empty(text: str) -> bool:
    return bool(text.strip())


def _has_tags(text: str) -> bool:
    return bool(_TAGS.search(text))


def _model_label(models: set[str]) -> str:
    return "+".join(sorted(models)) or "cache"


# ---- selection, planning, running ----

_EVIDENCE = """
    SELECT p.id, p.name, r.source_name, s.id, coalesce(s.summary, ''), r.raw_text
    FROM policy p
    JOIN policy_source ps ON ps.policy_id = p.id AND ps.found_by NOT IN ('similarity', 'llm')
    JOIN source s ON s.id = ps.source_id AND s.is_official
    JOIN raw_document r ON r.id = s.raw_document_id
    WHERE r.mime = 'text/markdown' AND r.raw_text <> ''
"""


def load_evidence(conn: psycopg.Connection, policy_ids: list[int] | None = None) -> list[Evidence]:
    query = _EVIDENCE + (" AND p.id = ANY(%s)" if policy_ids else "") + " ORDER BY p.id, s.id"
    by_policy: dict[int, Evidence] = {}
    with conn.cursor() as cursor:
        cursor.execute(query, (policy_ids,) if policy_ids else None)
        for pid, name, group, sid, title, text in cursor.fetchall():
            by_policy.setdefault(pid, Evidence(pid, name, group, [])).sources.append((sid, title, text))
    return list(by_policy.values())


def pending(conn: psycopg.Connection, evidence: list[Evidence]) -> list[Evidence]:
    """Policies whose summary is missing or was written from different evidence."""

    with conn.cursor() as cursor:
        cursor.execute("SELECT id, summary_input_hash FROM policy")
        current = dict(cursor.fetchall())
    return [e for e in evidence if current.get(e.policy_id) != e.input_hash]


def plan(evidence: list[Evidence]) -> dict[str, object]:
    """Estimate calls, input tokens and free-tier hours — no Gemma calls (``--dry-run``)."""

    rows: dict[str, dict[str, float]] = {}
    seen_sources: set[str] = set()
    for item in evidence:
        group = rows.setdefault(item.group, {"policies": 0, "direct": 0, "layered": 0, "calls": 0, "tokens": 0})
        group["policies"] += 1
        direct_tokens = gemma.estimate_tokens(
            POLICY_PROMPT.format(rules=RULES, note="", name=item.name, text=item.labelled([t for *_, t in item.sources])))
        if direct_tokens <= gemma.MAX_REQUEST_TOKENS:
            group["direct"] += 1
            group["calls"] += 1
            group["tokens"] += direct_tokens
            continue
        group["layered"] += 1
        for _, _, text in item.sources:
            key = _hash(text)
            if key in seen_sources:  # same PDF under another policy: cached, paid once
                continue
            seen_sources.add(key)
            pieces = math.ceil(len(text) / piece_chars())
            group["calls"] += pieces + (1 if pieces > 1 else 0)
            group["tokens"] += gemma.estimate_tokens(text) + 400 * pieces + 600 * (pieces > 1)
        group["calls"] += 1 + len(item.sources) // 25  # the policy layer (merges if many sources)
        group["tokens"] += 300 * len(item.sources) + 400
    per_minute = gemma.INPUT_TOKENS_PER_MINUTE * len(gemma.MODELS)
    total_tokens = sum(g["tokens"] for g in rows.values())
    for group in rows.values():
        group["hours_free_tier"] = round(group["tokens"] / per_minute / 60, 1)
    return {
        "policies": len(evidence),
        "calls": int(sum(g["calls"] for g in rows.values())),
        "input_tokens": int(total_tokens),
        "hours_free_tier": round(total_tokens / per_minute / 60, 1),
        "assumes": f"{gemma.INPUT_TOKENS_PER_MINUTE} input tokens/min x {len(gemma.MODELS)} models, no 503s",
        "by_source": {name: {k: int(v) if k != "hours_free_tier" else v for k, v in g.items()}
                      for name, g in sorted(rows.items(), key=lambda kv: kv[1]["tokens"])},
    }


def summarize(
    conn: psycopg.Connection,
    *,
    policy_ids: list[int] | None = None,
    max_chars: int | None = None,
    limit: int | None = None,
    client: httpx.Client | None = None,
    commit: bool = True,
) -> dict[str, object]:
    """Summarize pending policies (optionally only those with ≤ ``max_chars`` of evidence)."""

    todo = pending(conn, load_evidence(conn, policy_ids))
    if max_chars:
        todo = [e for e in todo if e.chars <= max_chars]
    todo = todo[:limit] if limit else todo
    owns_client = client is None
    client = client or httpx.Client(timeout=gemma.REQUEST_TIMEOUT + 10)
    summarizer = Summarizer(conn, client, commit=commit)
    results = []
    try:
        for i, evidence in enumerate(todo, 1):
            print(f"  summarize {i}/{len(todo)}: policy {evidence.policy_id} {evidence.name[:30]} "
                  f"({evidence.chars} chars)", file=sys.stderr, flush=True)
            results.append(summarizer.policy_summary(evidence))
    finally:
        if owns_client:
            client.close()
    return {
        "policies": len(results),
        "direct": sum(r["path"] == "direct" for r in results),
        "layered": sum(r["path"] == "layered" for r in results),
        "gemma_calls": summarizer.calls,
        "cache_hits": summarizer.cached,
        "flagged_unverified": [r for r in results if r["unverified"]],
    }
