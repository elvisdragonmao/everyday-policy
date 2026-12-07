"""行政院重要政策 (dataset 34, A2) loader against the real schema.

DB-backed via the rollback ``conn`` fixture; skipped when no database is reachable.
"""

from __future__ import annotations

import json
from pathlib import Path

from crawler.sources import ey_policies

RECORDS = json.loads((Path(__file__).parent / "fixtures" / "ey" / "dataset_34.json").read_text("utf-8"))


def _load_all(conn):
    totals = {"policies": 0, "sources": 0, "links": 0}
    for record in RECORDS:
        counts = ey_policies.load(conn, record)
        for key in totals:
            totals[key] += counts[key]
    return totals


def test_mints_a_policy_source_and_link_per_record(conn):
    totals = _load_all(conn)
    assert totals == {"policies": 2, "sources": 2, "links": 2}
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM policy")
        assert cur.fetchone()[0] == 2
        cur.execute("SELECT count(*) FROM source")
        assert cur.fetchone()[0] == 2
        cur.execute("SELECT count(*) FROM policy_source")
        assert cur.fetchone()[0] == 2


def test_decodes_entities_in_the_policy_name(conn):
    _load_all(conn)
    with conn.cursor() as cur:
        cur.execute("SELECT agency, region, url FROM policy WHERE name = %s", ("新竹先導公車擴大服務",))
        assert cur.fetchone() == ("行政院", "全國", RECORDS[1]["來源網址"])
        cur.execute("SELECT count(*) FROM policy WHERE name LIKE %s", ("《食品安全衛生管理法》修正—%",))
        assert cur.fetchone()[0] == 1  # &mdash; decoded to —


def test_body_is_stored_as_raw_text(conn):
    _load_all(conn)
    with conn.cursor() as cur:
        cur.execute(
            "SELECT r.raw_text FROM source s JOIN raw_document r ON r.id = s.raw_document_id "
            "WHERE s.external_id = %s",
            (RECORDS[1]["來源網址"],),
        )
        assert cur.fetchone()[0] == "推動新竹地區先導公車試辦計畫，擴大服務路線。"


def test_is_idempotent(conn):
    _load_all(conn)
    again = _load_all(conn)
    assert again == {"policies": 0, "sources": 0, "links": 0}
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM policy")
        assert cur.fetchone()[0] == 2
