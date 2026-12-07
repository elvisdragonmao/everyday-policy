"""Idempotent upserts for the entities and links a source writes.

Every source fetches, saves a ``raw_document`` (``raw.save_raw_document``), then writes the entities
parsed from it through these helpers, so the upsert rules (how a row is deduped, which columns a
link carries) live in one place instead of being copied into each source. Re-running a source must
not duplicate rows — each helper returns ``(id, created)`` or a ``created`` bool so a source can
report per-run counts.

Scope rules from the plan:
- Only policy-listing sources call ``upsert_policy``; reports/notices are ``upsert_source`` only.
- ``found_by`` on a link the crawler writes itself is ``'manual'`` (an authoritative, parsed link);
  ``'similarity'`` / ``'llm'`` links are the linking stage's, not the crawler's.
"""

from __future__ import annotations

from datetime import date
from typing import Any, Iterable

import psycopg
from psycopg.types.json import Jsonb


def upsert_policy(
    cursor: psycopg.Cursor,
    *,
    name: str,
    region: str,
    agency: str | None = None,
    measure_type: str | None = None,
    url: str | None = None,
) -> tuple[int, bool]:
    """A policy row, deduped by (name, region). Returns (id, created)."""

    cursor.execute("SELECT id FROM policy WHERE name = %s AND region = %s", (name, region))
    row = cursor.fetchone()
    if row is not None:
        return (row[0], False)
    cursor.execute(
        "INSERT INTO policy (name, agency, region, measure_type, url) VALUES (%s, %s, %s, %s, %s) RETURNING id",
        (name, agency, region, measure_type, url),
    )
    return (cursor.fetchone()[0], True)


def upsert_source(
    cursor: psycopg.Cursor,
    *,
    raw_document_id: int,
    source_name: str,
    external_id: str | None = None,
    is_official: bool = True,
    link: str | None = None,
    publisher: str | None = None,
    published_at: date | None = None,
    summary: str | None = None,
    meta: dict[str, Any] | None = None,
) -> tuple[int, bool]:
    """A source row. Deduped by (external_id, source_name) when an external_id is given, else by
    raw_document_id. ``source_name`` is the loader's name (``raw_document.source_name``), used only
    to scope the external_id so two sources' native ids can never collide. Returns (id, created)."""

    if external_id is not None:
        cursor.execute(
            """
            SELECT s.id FROM source s
            JOIN raw_document r ON r.id = s.raw_document_id
            WHERE s.external_id = %s AND r.source_name = %s
            """,
            (external_id, source_name),
        )
    else:
        cursor.execute("SELECT id FROM source WHERE raw_document_id = %s", (raw_document_id,))
    row = cursor.fetchone()
    if row is not None:
        return (row[0], False)
    cursor.execute(
        """
        INSERT INTO source
            (raw_document_id, is_official, link, publisher, published_at, summary, external_id, meta)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
        RETURNING id
        """,
        (
            raw_document_id,
            is_official,
            link,
            publisher,
            published_at,
            summary,
            external_id,
            Jsonb(meta) if meta is not None else Jsonb({}),
        ),
    )
    return (cursor.fetchone()[0], True)


def upsert_statistic(
    cursor: psycopg.Cursor,
    *,
    name: str,
    number: float | None,
    unit: str | None,
    period: str | None,
    region: str | None,
    source_id: int | None,
    quote: str | None,
) -> tuple[int, bool]:
    """One number with its context, deduped by (name, period, source_id). Returns (id, created)."""

    cursor.execute(
        "SELECT id FROM statistic WHERE name = %s AND period IS NOT DISTINCT FROM %s AND source_id IS NOT DISTINCT FROM %s",
        (name, period, source_id),
    )
    row = cursor.fetchone()
    if row is not None:
        return (row[0], False)
    cursor.execute(
        """
        INSERT INTO statistic (name, number, unit, period, region, source_id, quote)
        VALUES (%s, %s, %s, %s, %s, %s, %s)
        RETURNING id
        """,
        (name, number, unit, period, region, source_id, quote),
    )
    return (cursor.fetchone()[0], True)


def insert_policy_event(
    cursor: psycopg.Cursor,
    *,
    stage: str,
    date: date | None = None,
    policy_id: int | None = None,
    law_id: int | None = None,
    source_id: int | None = None,
) -> tuple[int, bool]:
    """A dated process step, deduped by (stage, date, policy_id, law_id, source_id). At least one of
    policy_id/law_id/source_id must be given (table CHECK). Returns (id, created).

    An event anchored only to its source (no policy_id/law_id) is deduped by (stage, date,
    source_id) alone: ``pipeline link-events`` later fills in policy_id/law_id on that row (or
    splits it into one row per policy), and a re-crawl must find those rows instead of adding an
    unlinked copy."""

    if policy_id is None and law_id is None and source_id is None:
        raise ValueError("policy_event needs at least one of policy_id/law_id/source_id")
    if policy_id is None and law_id is None:
        cursor.execute(
            "SELECT id FROM policy_event WHERE stage = %s AND date IS NOT DISTINCT FROM %s AND source_id = %s "
            "ORDER BY id LIMIT 1",
            (stage, date, source_id),
        )
    else:
        cursor.execute(
            """
            SELECT id FROM policy_event
            WHERE stage = %s AND date IS NOT DISTINCT FROM %s
              AND policy_id IS NOT DISTINCT FROM %s
              AND law_id IS NOT DISTINCT FROM %s
              AND source_id IS NOT DISTINCT FROM %s
            """,
            (stage, date, policy_id, law_id, source_id),
        )
    row = cursor.fetchone()
    if row is not None:
        return (row[0], False)
    cursor.execute(
        "INSERT INTO policy_event (policy_id, law_id, stage, date, source_id) VALUES (%s, %s, %s, %s, %s) RETURNING id",
        (policy_id, law_id, stage, date, source_id),
    )
    return (cursor.fetchone()[0], True)


def save_keywords(cursor: psycopg.Cursor, owner_type: str, owner_id: int, terms: Iterable[str]) -> int:
    """Store bold/emphasis terms for an owner (抓粗體), skipping ones already stored. Returns how
    many new rows were written."""

    written = 0
    for term in terms:
        term = term.strip()
        if not term:
            continue
        cursor.execute(
            "SELECT 1 FROM keyword WHERE owner_type = %s AND owner_id = %s AND term = %s",
            (owner_type, owner_id, term),
        )
        if cursor.fetchone() is not None:
            continue
        cursor.execute(
            "INSERT INTO keyword (owner_type, owner_id, term) VALUES (%s, %s, %s)",
            (owner_type, owner_id, term),
        )
        written += 1
    return written


def _link(
    cursor: psycopg.Cursor, table: str, columns: tuple[str, str], ids: tuple[int, int], found_by: str
) -> bool:
    """Insert one link row if absent (ON CONFLICT DO NOTHING on the pair's unique constraint)."""

    cursor.execute(
        f"INSERT INTO {table} ({columns[0]}, {columns[1]}, found_by) VALUES (%s, %s, %s) "
        f"ON CONFLICT ({columns[0]}, {columns[1]}) DO NOTHING RETURNING id",
        (ids[0], ids[1], found_by),
    )
    return cursor.fetchone() is not None


def link_policy_source(cursor: psycopg.Cursor, policy_id: int, source_id: int, *, found_by: str = "manual") -> bool:
    return _link(cursor, "policy_source", ("policy_id", "source_id"), (policy_id, source_id), found_by)


def link_source_statistic(cursor: psycopg.Cursor, source_id: int, statistic_id: int, *, found_by: str = "manual") -> bool:
    return _link(cursor, "source_statistic", ("source_id", "statistic_id"), (source_id, statistic_id), found_by)


def link_policy_statistic(cursor: psycopg.Cursor, policy_id: int, statistic_id: int, *, found_by: str = "manual") -> bool:
    return _link(cursor, "policy_statistic", ("policy_id", "statistic_id"), (policy_id, statistic_id), found_by)
