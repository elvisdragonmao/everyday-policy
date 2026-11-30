"""Statistics extraction (Task 9): pull numbers out of 績效報告 text with Gemma.

The 施政績效報告 loader lands each report as a ``source`` whose ``raw_document.raw_text`` is the full
PDF text — prose, not a table. This stage asks Gemma to read the number-bearing paragraphs and
return structured ``{name, number, unit, period, quote}`` items, then writes each as a ``statistic``
row linked to the report (``source_statistic``, ``found_by='llm'``).

**Verbatim-quote check (the task's hard rule).** Gemma must copy the exact sentence a number came
from into ``quote``. A row is kept **only if its quote appears verbatim in the report text**; a
number whose quote we cannot find is a hallucination and is dropped. This both guards against made-up
figures and gives every stored statistic a checkable provenance string.

Idempotent per source: a report that already has any ``source_statistic`` row is skipped (it was
processed), so a re-run only picks up reports added since. ``--limit`` caps reports per run (quota);
``--dry-run`` tallies the input tokens the pending reports would cost without calling Gemma.
"""

from __future__ import annotations

import re

import psycopg

from pipeline import llm

# Which sources this stage reads. 績效報告 is free-text prose; DGBAS already arrives structured, so
# it is loaded straight to `statistic` by its crawler and is not sent here.
PERF_SOURCE = "施政績效報告"

# Pack number-bearing paragraphs up to this many characters per Gemma call (keeps calls small and
# well under the token/min budget; one report becomes a handful of calls, not dozens).
SEGMENT_CHARS = 2500

# Arabic digits only: 績效報告 statistics are written "1,234億元 / 99.9% / 3.6億". Matching CJK
# numerals too would keep headings ("一、前言") and prose ("一段說明"), swamping the real figures.
_HAS_DIGIT = re.compile(r"[0-9]")
_PARAGRAPH = re.compile(r"[^\n]+")

_PROMPT = """你是政府統計資料的擷取助手。以下是一份施政績效報告的片段。
請找出文中「明確陳述的統計數字」，每一筆輸出一個物件，欄位：
- name：這個數字衡量的事物（繁體中文簡短描述）
- number：純數值，去掉逗號與單位（例如 12345.6）
- unit：單位（例如 億元、人、%、件），沒有則空字串
- period：時間或年度（例如 113年、111-113年），沒有則空字串
- quote：**原文中一字不差**、包含該數字的完整句子或片語（必須是下列文字的連續子字串）

只回傳一個 JSON 陣列，不要有說明或程式碼圍欄。若片段中沒有任何明確數字，回傳 []。
不要自行推算或換算數字；number 必須直接出自原文。

片段：
---
{segment}
---"""


def candidate_sources(
    conn: psycopg.Connection, *, source_name: str = PERF_SOURCE, limit: int | None = None
) -> list[tuple[int, str]]:
    """(source_id, raw_text) for report sources that have no statistics yet (unprocessed)."""

    sql = """
        SELECT s.id, r.raw_text
        FROM source s
        JOIN raw_document r ON r.id = s.raw_document_id
        WHERE r.source_name = %s
          AND r.raw_text IS NOT NULL AND r.raw_text <> ''
          AND NOT EXISTS (SELECT 1 FROM source_statistic ss WHERE ss.source_id = s.id)
        ORDER BY s.id
    """
    with conn.cursor() as cursor:
        cursor.execute(sql + ("" if limit is None else "\nLIMIT %s"), (source_name,) if limit is None else (source_name, limit))
        return [(row[0], row[1]) for row in cursor.fetchall()]


def number_segments(text: str, *, segment_chars: int = SEGMENT_CHARS) -> list[str]:
    """Keep only paragraphs that contain a digit, packed into ~segment_chars-sized blocks."""

    segments: list[str] = []
    current = ""
    for paragraph in _PARAGRAPH.findall(text or ""):
        paragraph = paragraph.strip()
        if not paragraph or not _HAS_DIGIT.search(paragraph):
            continue
        if current and len(current) + 1 + len(paragraph) > segment_chars:
            segments.append(current)
            current = paragraph
        else:
            current = f"{current}\n{paragraph}" if current else paragraph
    if current:
        segments.append(current)
    return segments


def _parse_number(raw: object) -> float | None:
    """A plain numeric from Gemma's ``number`` field, or None if it is not a bare number."""

    if isinstance(raw, (int, float)):
        return float(raw)
    if not isinstance(raw, str):
        return None
    cleaned = raw.replace(",", "").replace("%", "").strip()
    try:
        return float(cleaned)
    except ValueError:
        return None


def verified_rows(items: list[dict], source_text: str) -> tuple[list[dict], dict[str, int]]:
    """Drop items whose quote is not verbatim in the report or whose number is not numeric.

    Returns the kept rows and a reject tally (``no_quote`` / ``bad_number``) for the run report.
    """

    kept: list[dict] = []
    rejects = {"no_quote": 0, "bad_number": 0}
    for item in items:
        if not isinstance(item, dict):
            rejects["no_quote"] += 1
            continue
        quote = (item.get("quote") or "").strip()
        number = _parse_number(item.get("number"))
        if not quote or quote not in source_text:  # the hard anti-hallucination check
            rejects["no_quote"] += 1
            continue
        if number is None:
            rejects["bad_number"] += 1
            continue
        kept.append(
            {
                "name": (item.get("name") or "").strip() or quote[:60],
                "number": number,
                "unit": (item.get("unit") or "").strip() or None,
                "period": (item.get("period") or "").strip() or None,
                "quote": quote,
            }
        )
    return kept, rejects


def extract_rows(client: llm.GemmaClient, source_text: str) -> tuple[list[dict], dict[str, int]]:
    """Run Gemma over every number-bearing segment of one report and verify each returned item."""

    all_items: list[dict] = []
    for segment in number_segments(source_text):
        # Generous budget: Gemma 4 prepends a chain-of-thought preamble, and a dense segment can
        # yield a long array — both must fit or the trailing JSON is cut off (see llm.extract_json).
        result = client.generate_json(_PROMPT.format(segment=segment), max_output_tokens=8192)
        if isinstance(result, list):
            all_items.extend(result)
    return verified_rows(all_items, source_text)


def _insert_stat(cursor: psycopg.Cursor, source_id: int, row: dict) -> bool:
    """Insert one statistic + its source link; skip a duplicate (same source/name/period/number)."""

    cursor.execute(
        """
        SELECT 1 FROM statistic
        WHERE source_id = %s AND name = %s
          AND coalesce(period, '') = coalesce(%s, '')
          AND number IS NOT DISTINCT FROM %s
        """,
        (source_id, row["name"], row["period"], row["number"]),
    )
    if cursor.fetchone() is not None:
        return False
    cursor.execute(
        """
        INSERT INTO statistic (name, number, unit, period, source_id, quote)
        VALUES (%s, %s, %s, %s, %s, %s) RETURNING id
        """,
        (row["name"], row["number"], row["unit"], row["period"], source_id, row["quote"]),
    )
    statistic_id = cursor.fetchone()[0]
    cursor.execute(
        """
        INSERT INTO source_statistic (source_id, statistic_id, found_by)
        VALUES (%s, %s, 'llm') ON CONFLICT (source_id, statistic_id) DO NOTHING
        """,
        (source_id, statistic_id),
    )
    return True


def run_stats(
    conn: psycopg.Connection,
    client: llm.GemmaClient | None = None,
    *,
    source_name: str = PERF_SOURCE,
    limit: int | None = None,
    dry_run: bool = False,
    commit: bool = True,
) -> dict[str, int]:
    """Extract statistics from pending reports. Commits per report so progress is crash-safe.

    ``dry_run`` reports the backlog (reports + estimated input tokens) without calling Gemma, for the
    plan's budget rule. Otherwise each report is processed in its own transaction. Tests pass
    ``commit=False`` so the fixture's rollback cleans up.
    """

    sources = candidate_sources(conn, source_name=source_name, limit=limit)
    if dry_run:
        tokens = sum(
            llm.estimate_tokens(segment)
            for _id, text in sources
            for segment in number_segments(text)
        )
        return {"reports_pending": len(sources), "est_input_tokens": tokens}

    client = client or llm.GemmaClient()
    totals = {"reports": 0, "accepted": 0, "rejected_no_quote": 0, "rejected_bad_number": 0, "failed": 0}
    for source_id, text in sources:
        try:
            rows, rejects = extract_rows(client, text)
        except llm.MissingApiKey:
            raise  # no key is systemic — stop rather than mark every report failed
        except llm.LlmError:
            # a transient give-up (e.g. the free tier's bursty 503) on one report must not abort the
            # whole batch; nothing is committed for it, so a re-run retries the untouched report
            if commit:
                conn.rollback()
            totals["failed"] += 1
            continue
        with conn.cursor() as cursor:
            accepted = sum(_insert_stat(cursor, source_id, row) for row in rows)
        if commit:
            conn.commit()  # one report at a time — a later 503 does not lose earlier reports
        totals["reports"] += 1
        totals["accepted"] += accepted
        totals["rejected_no_quote"] += rejects["no_quote"]
        totals["rejected_bad_number"] += rejects["bad_number"]
    return totals
