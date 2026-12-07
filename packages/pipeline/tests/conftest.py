"""Shared pytest fixtures for the pipeline tests.

DB-backed tests run against an empty slate inside a rolled-back transaction (like the crawler's): each
test TRUNCATEs the content tables, so counts are exact and teardown restores real rows. Skipped when
no database is reachable.
"""

from __future__ import annotations

import psycopg
import pytest

from crawler.db import connect

_CONTENT_TABLES = (
    "raw_document",
    "policy",
    "law",
    "law_article",
    "source",
    "statistic",
    "chunk",
    "keyword",
    "policy_event",
    "generated_page",
    "policy_law",
    "policy_policy",
    "policy_source",
    "source_law",
    "source_statistic",
    "source_source",
    "policy_statistic",
    "source_ai_summary",
    "summary_cache",
)


@pytest.fixture
def conn():
    """A connection whose transaction starts empty and is always rolled back (never persists)."""

    try:
        connection = connect()
    except psycopg.OperationalError as error:
        pytest.skip(f"no database available: {error}")
    try:
        with connection.cursor() as cursor:
            cursor.execute("TRUNCATE " + ", ".join(_CONTENT_TABLES) + " CASCADE")
        yield connection
    finally:
        connection.rollback()
        connection.close()
