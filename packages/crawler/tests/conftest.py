"""Shared pytest fixtures for the crawler tests.

The ``conn`` fixture here replaces the per-file copies. DB-backed loader tests assert on exact row
counts and on whole-table totals (e.g. "there are 8 sources"), so they need to run against an empty
database — but dev and tests share one database, and a real crawl leaves rows behind. Each test's
transaction therefore starts by TRUNCATE-ing the content tables: plain TRUNCATE is transactional in
Postgres and resets no sequences, so the test sees a clean slate and the rollback in teardown
restores every real row untouched. A test that needs reference rows inserts them itself.
"""

from __future__ import annotations

import psycopg
import pytest

from crawler.db import connect

# Every table that holds crawled/derived content (not pgmigrations). Truncating these with CASCADE
# clears the whole graph; they are listed explicitly so the clean slate is total and obvious.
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
    "policy_statistic",
)


@pytest.fixture
def report_pdf() -> bytes:
    """A one-page PDF with a normal line and one bold run ("BOLD METRIC"), for report-source tests."""

    import pymupdf

    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "annual report body text", fontname="helv", fontsize=12)
    page.insert_text((72, 100), "BOLD METRIC", fontname="hebo", fontsize=12)  # Helvetica-Bold
    data = doc.tobytes()
    doc.close()
    return data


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
        connection.rollback()  # restores every real row the TRUNCATE cleared
        connection.close()
