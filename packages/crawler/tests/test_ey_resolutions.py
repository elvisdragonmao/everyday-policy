"""行政院院會決議／議案 (dataset 40, A3) loader against the real schema.

DB-backed via the rollback ``conn`` fixture; skipped when no database is reachable.
"""

from __future__ import annotations

import datetime
import json
from pathlib import Path

from crawler.sources import ey_resolutions

RECORDS = json.loads((Path(__file__).parent / "fixtures" / "ey" / "dataset_40.json").read_text("utf-8"))


def _load_all(conn):
    totals = {"sources": 0, "events": 0}
    for record in RECORDS:
        counts = ey_resolutions.load(conn, record)
        for key in totals:
            totals[key] += counts[key]
    return totals


def test_writes_a_source_and_event_per_record_no_policy(conn):
    totals = _load_all(conn)
    assert totals == {"sources": 2, "events": 2}
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM source")
        assert cur.fetchone()[0] == 2
        cur.execute("SELECT count(*) FROM policy")
        assert cur.fetchone()[0] == 0  # resolutions are not policies
        cur.execute("SELECT DISTINCT stage FROM policy_event")
        assert cur.fetchall() == [("院會決議",)]


def test_event_dates_and_source_anchor(conn):
    _load_all(conn)
    with conn.cursor() as cur:
        cur.execute(
            "SELECT e.date FROM policy_event e JOIN source s ON s.id = e.source_id "
            "WHERE s.external_id = %s",
            (RECORDS[0]["來源網址"],),
        )
        assert cur.fetchone()[0] == datetime.date(2026, 11, 20)


def test_strips_css_junk_and_keeps_attachments_in_meta(conn):
    _load_all(conn)
    with conn.cursor() as cur:
        cur.execute(
            "SELECT r.raw_text, s.meta FROM source s JOIN raw_document r ON r.id = s.raw_document_id "
            "WHERE s.external_id = %s",
            (RECORDS[0]["來源網址"],),
        )
        raw_text, meta = cur.fetchone()
        assert raw_text.startswith("行政院會今日通過")  # #photoshow {...} stripped
        assert len(meta["attachments"]) == 2


def test_is_idempotent(conn):
    _load_all(conn)
    again = _load_all(conn)
    assert again == {"sources": 0, "events": 0}
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM policy_event")
        assert cur.fetchone()[0] == 2


def test_recrawl_keeps_events_the_pipeline_linked(conn):
    """pipeline link-events fills policy_id on the event (or adds one row per policy); a re-crawl
    must find those rows, not add an unlinked copy."""

    _load_all(conn)
    with conn.cursor() as cur:
        cur.execute("INSERT INTO policy (name, region) VALUES ('p', '全國') RETURNING id")
        policy_id = cur.fetchone()[0]
        cur.execute("UPDATE policy_event SET policy_id = %s", (policy_id,))
    assert _load_all(conn) == {"sources": 0, "events": 0}
    with conn.cursor() as cur:
        cur.execute("SELECT count(*), count(policy_id) FROM policy_event")
        assert cur.fetchone() == (2, 2)
