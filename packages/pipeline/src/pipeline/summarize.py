"""Policy summaries (Task 10): Gemma writes short_summary + full_summary per policy.

A ``policy`` row starts with only a name, agency and keywords — no prose. This stage assembles the
evidence already linked to it (its attached sources' summaries and the laws it references) and asks
Gemma for two Traditional-Chinese summaries grounded **only** in that evidence:

- ``short_summary`` — one sentence; this is what search matches against (plan §2).
- ``full_summary``  — a short paragraph; this feeds the page TL;DR.

Written **once per changed policy and cached** (plan §5), never at query time. The cache key is
``summary_input_hash`` = a hash of the assembled evidence + model + prompt version: a policy whose
evidence is unchanged is skipped, and one whose evidence moved is rewritten. ``--force`` rewrites
every policy regardless.

Until a policy has summaries it has no chunks (``chunk.py`` chunks ``short_summary || full_summary``),
so until this stage runs, search returns only law/source chunks. After it runs, re-run
``pipeline chunk`` then ``pipeline embed`` to make the policies themselves searchable.
"""

from __future__ import annotations

import hashlib
import json
import os

import psycopg

from pipeline import llm

# Bump when the prompt changes so every cached summary is treated as stale and rewritten.
PROMPT_VERSION = "1"
# Cap the evidence sent to Gemma (chars) to stay well under the free-tier token/min budget.
CONTEXT_CHARS = 6000

_PROMPT = """你是政策說明撰寫助手。請根據下列「已知資料」撰寫兩段繁體中文說明。
**只能依據已知資料，不得杜撰或加入資料中沒有的數字、法規或結論。**

- short_summary：用一句話（約 40–60 字）說明這項政策是什麼、與民眾的關係，供檢索比對使用。
- full_summary：用一小段（約 100–200 字）說明政策的內容、目的與現況。

只回傳一個 JSON 物件，欄位為 short_summary 與 full_summary，不要有任何其他文字或程式碼圍欄。

已知資料：
---
{context}
---"""


def _context(row: dict) -> str:
    """Assemble one policy's evidence block from its own fields, linked laws and source summaries."""

    keywords = "、".join(row["keywords"]) if row["keywords"] else ""
    sources = (row["source_summaries"] or "").strip()
    if len(sources) > CONTEXT_CHARS:
        sources = sources[:CONTEXT_CHARS]
    lines = [
        f"政策名稱：{row['name']}",
        f"主管機關：{row['agency']}" if row["agency"] else "",
        f"地區：{row['region']}",
        f"措施類型：{row['measure_type']}" if row["measure_type"] else "",
        f"關鍵字：{keywords}" if keywords else "",
        f"相關法規：{row['law_names']}" if row["law_names"] else "",
        f"相關來源摘要：\n{sources}" if sources else "",
    ]
    return "\n".join(line for line in lines if line)


def _input_hash(context: str, model: str) -> str:
    return hashlib.sha256(f"{PROMPT_VERSION}\n{model}\n{context}".encode("utf-8")).hexdigest()


def pending_policies(
    conn: psycopg.Connection, model: str, *, force: bool = False, limit: int | None = None
) -> list[tuple[int, str, str]]:
    """(policy_id, context, input_hash) for policies whose summary is missing or out of date."""

    sql = """
        SELECT p.id, p.name, p.region, coalesce(p.agency, ''), coalesce(p.measure_type, ''),
               p.plain_keywords, p.summary_input_hash,
               coalesce(string_agg(DISTINCT s.summary, ' | ')
                        FILTER (WHERE s.summary IS NOT NULL AND s.summary <> ''), ''),
               coalesce(string_agg(DISTINCT l.name, '、')
                        FILTER (WHERE l.name IS NOT NULL), '')
        FROM policy p
        LEFT JOIN policy_source ps ON ps.policy_id = p.id
        LEFT JOIN source s ON s.id = ps.source_id
        LEFT JOIN policy_law pl ON pl.policy_id = p.id
        LEFT JOIN law l ON l.id = pl.law_id
        GROUP BY p.id
        ORDER BY p.id
    """
    pending: list[tuple[int, str, str]] = []
    with conn.cursor() as cursor:
        cursor.execute(sql)
        for pid, name, region, agency, measure_type, keywords, stored_hash, src, laws in cursor:
            context = _context(
                {
                    "name": name,
                    "region": region,
                    "agency": agency,
                    "measure_type": measure_type,
                    "keywords": keywords,
                    "law_names": laws,
                    "source_summaries": src,
                }
            )
            input_hash = _input_hash(context, model)
            if not force and stored_hash == input_hash:
                continue  # evidence unchanged since the last summary — skip
            pending.append((pid, context, input_hash))
            if limit is not None and len(pending) >= limit:
                break
    return pending


def summarize_one(client: llm.GemmaClient, context: str) -> tuple[str, str]:
    """Ask Gemma for {short_summary, full_summary}. Raises ValueError on a malformed response."""

    # Room for Gemma 4's chain-of-thought preamble plus the two summaries (see llm.extract_json).
    result = client.generate_json(_PROMPT.format(context=context), max_output_tokens=4096)
    if not isinstance(result, dict):
        raise ValueError(f"expected a JSON object, got {type(result).__name__}")
    short = (result.get("short_summary") or "").strip()
    full = (result.get("full_summary") or "").strip()
    if not short or not full:
        raise ValueError("missing short_summary or full_summary")
    return short, full


def run_summaries(
    conn: psycopg.Connection,
    client: llm.GemmaClient | None = None,
    *,
    force: bool = False,
    limit: int | None = None,
    dry_run: bool = False,
    commit: bool = True,
) -> dict[str, int]:
    """Summarize every changed policy. Commits per policy so a long run is resumable.

    ``dry_run`` reports the backlog without calling Gemma. A per-policy malformed response or
    transient give-up (e.g. a bursty 503) is counted (``failed``) and skipped, so one blip does not
    abort the batch; only a missing key stops the run (nothing could succeed). Tests pass
    ``commit=False``.
    """

    model = client.model if client is not None else os.environ.get("GEMMA_MODEL", llm.DEFAULT_MODEL)
    pending = pending_policies(conn, model, force=force, limit=limit)
    if dry_run:
        tokens = sum(llm.estimate_tokens(context) for _id, context, _h in pending)
        return {"policies_pending": len(pending), "est_input_tokens": tokens}

    client = client or llm.GemmaClient()
    totals = {"summarized": 0, "failed": 0}
    for policy_id, context, input_hash in pending:
        try:
            short, full = summarize_one(client, context)
        except llm.MissingApiKey:
            raise  # no key is systemic — stop rather than mark every policy failed
        except (ValueError, json.JSONDecodeError, llm.LlmError):
            # a malformed response or a transient give-up (bursty 503) on one policy is counted and
            # skipped; the policy keeps its old hash, so a re-run retries just the ones left
            totals["failed"] += 1
            continue
        with conn.cursor() as cursor:
            cursor.execute(
                """
                UPDATE policy
                SET short_summary = %s, full_summary = %s,
                    summary_input_hash = %s, summary_model = %s
                WHERE id = %s
                """,
                (short, full, input_hash, model, policy_id),
            )
        if commit:
            conn.commit()
        totals["summarized"] += 1
    return totals
