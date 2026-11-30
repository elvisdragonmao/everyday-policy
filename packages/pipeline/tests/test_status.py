import datetime as dt

import psycopg
import pytest

from crawler.db import connect
from pipeline import status

MODEL = "test-model"
# Our own report source name, so the stats read-out never counts real 施政績效報告 rows in the DB.
TEST_SOURCE = "施政績效報告-status-test"


# --- pure helper (no database) -----------------------------------------------


def test_max_pending_age_picks_the_oldest_stage():
    report = {
        "summaries": {"pending": 1, "oldest_pending_age_seconds": 100},
        "stats": {"pending": 2, "oldest_pending_age_seconds": 9000},
    }
    assert status.max_pending_age_seconds(report) == 9000


def test_max_pending_age_is_none_when_nothing_pending():
    report = {
        "summaries": {"pending": 0, "oldest_pending_age_seconds": None},
        "stats": {"pending": 0, "oldest_pending_age_seconds": None},
    }
    assert status.max_pending_age_seconds(report) is None


# --- integration: real tables ------------------------------------------------


@pytest.fixture
def conn():
    try:
        connection = connect()
    except psycopg.OperationalError as error:
        pytest.skip(f"no database available: {error}")
    try:
        yield connection
    finally:
        connection.rollback()  # never persist test rows
        connection.close()


def _report_source(cur, *, fetched_at: dt.datetime) -> int:
    cur.execute(
        """
        INSERT INTO raw_document (url, source_name, content_hash, raw_text, fetched_at)
        VALUES (%s, %s, %s, %s, %s) RETURNING id
        """,
        ("test://perf-status", TEST_SOURCE, "hash-status", "本年度編列1,234億元。", fetched_at),
    )
    raw_id = cur.fetchone()[0]
    cur.execute(
        "INSERT INTO source (raw_document_id, external_id) VALUES (%s, %s) RETURNING id",
        (raw_id, "test-status-1"),
    )
    return cur.fetchone()[0]


def test_collect_counts_a_pending_report_and_its_age(conn):
    two_hours_ago = dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=2)
    with conn.cursor() as cur:
        source_id = _report_source(cur, fetched_at=two_hours_ago)

    report = status.collect(conn, model=MODEL, source_name=TEST_SOURCE)
    assert report["stats"]["pending"] >= 1
    # ~2h old, with slack for clock/query time; proves the age comes from fetched_at
    assert report["stats"]["oldest_pending_age_seconds"] >= 2 * 3600 - 120

    # once the report has a statistic linked, it is no longer pending and drops out of the read-out
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO statistic (name, number, source_id) VALUES ('x', 1, %s) RETURNING id",
            (source_id,),
        )
        stat_id = cur.fetchone()[0]
        cur.execute(
            "INSERT INTO source_statistic (source_id, statistic_id, found_by) VALUES (%s, %s, 'llm')",
            (source_id, stat_id),
        )
    cleared = status.collect(conn, model=MODEL, source_name=TEST_SOURCE)
    assert cleared["stats"]["pending"] == 0
    assert cleared["stats"]["oldest_pending_age_seconds"] is None


def test_collect_counts_a_policy_with_no_summary_as_pending(conn):
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO policy (name, region, plain_keywords) VALUES (%s, %s, %s) RETURNING id",
            ("某待摘要政策", "全國", ["健保"]),
        )
        policy_id = cur.fetchone()[0]

    report = status.collect(conn, model=MODEL, source_name=TEST_SOURCE)
    # a freshly inserted, unsummarized policy must show up in the summaries backlog
    assert report["summaries"]["pending"] >= 1
    assert policy_id  # inserted
