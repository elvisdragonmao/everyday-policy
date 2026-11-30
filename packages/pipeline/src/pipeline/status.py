"""Operational read-out for running the Gemma stages unattended.

Deploying the pipeline without someone watching rests on two pieces:

1. **A scheduled runner** (``pipeline run-pending``, driven by cron/systemd) that drains the Gemma
   stages by simply re-running them. Both stages derive their backlog from the database — pending
   summaries are policies whose ``summary_input_hash`` is stale, pending statistics are 績效報告
   sources with no ``source_statistic`` yet — so a re-run only processes what has not landed. A
   transient free-tier 503 therefore just leaves an item pending for the next tick; nothing is lost
   and no in-process heroics are needed.

2. **This module** — the alarm. ``collect`` reports, per Gemma stage, how many items are still
   pending and how old the oldest one is. A monitor turns "silently stuck forever" into a page: the
   backlog draining is healthy, but a pending item that keeps getting *older* across runs is a
   report wedged by a persistent error (not a passing 503) and wants a human.

``collect`` is read-only and needs no API key: it only reads the database. ``policy`` carries no
timestamp of its own, so a pending policy's age is taken from the oldest ``fetched_at`` of the
sources attached to it (the evidence it is waiting to be summarized from).
"""

from __future__ import annotations

import datetime as dt
import os

import psycopg

from pipeline import llm, stats, summarize

# Which Gemma stages this read-out covers; each key also names its block in the report.
STAGES = ("summaries", "stats")


def _pending_stats_age_seconds(conn: psycopg.Connection, source_name: str) -> int | None:
    """Age (seconds) of the oldest unprocessed 績效報告, or None if none are pending."""

    sql = """
        SELECT extract(epoch FROM now() - min(r.fetched_at))
        FROM source s
        JOIN raw_document r ON r.id = s.raw_document_id
        WHERE r.source_name = %s
          AND r.raw_text IS NOT NULL AND r.raw_text <> ''
          AND NOT EXISTS (SELECT 1 FROM source_statistic ss WHERE ss.source_id = s.id)
    """
    with conn.cursor() as cursor:
        cursor.execute(sql, (source_name,))
        value = cursor.fetchone()[0]
    return None if value is None else int(value)


def _pending_summary_age_seconds(conn: psycopg.Connection, policy_ids: list[int]) -> int | None:
    """Age (seconds) of the oldest evidence behind a pending policy, or None if none are pending."""

    if not policy_ids:
        return None
    sql = """
        SELECT extract(epoch FROM now() - min(r.fetched_at))
        FROM policy_source ps
        JOIN source s ON s.id = ps.source_id
        JOIN raw_document r ON r.id = s.raw_document_id
        WHERE ps.policy_id = ANY(%s)
    """
    with conn.cursor() as cursor:
        cursor.execute(sql, (policy_ids,))
        value = cursor.fetchone()[0]
    return None if value is None else int(value)


def collect(
    conn: psycopg.Connection, *, model: str | None = None, source_name: str = stats.PERF_SOURCE
) -> dict:
    """Pending count and oldest-pending age for each Gemma stage. Read-only; no API key needed."""

    model = model or os.environ.get("GEMMA_MODEL", llm.DEFAULT_MODEL)
    pending_summaries = summarize.pending_policies(conn, model)
    summary_ids = [policy_id for policy_id, _context, _hash in pending_summaries]
    pending_reports = stats.candidate_sources(conn, source_name=source_name)
    return {
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "model": model,
        "summaries": {
            "pending": len(summary_ids),
            "oldest_pending_age_seconds": _pending_summary_age_seconds(conn, summary_ids),
        },
        "stats": {
            "pending": len(pending_reports),
            "oldest_pending_age_seconds": _pending_stats_age_seconds(conn, source_name),
        },
    }


def max_pending_age_seconds(report: dict) -> int | None:
    """The oldest pending age across all stages, or None when nothing is pending anywhere."""

    ages = [
        report[stage]["oldest_pending_age_seconds"]
        for stage in STAGES
        if report[stage]["oldest_pending_age_seconds"] is not None
    ]
    return max(ages) if ages else None
