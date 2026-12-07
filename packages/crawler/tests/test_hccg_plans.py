"""新竹市施政計畫 (D3) load: policy + linked source(s) against the real schema (rollback conn)."""

from __future__ import annotations

from pathlib import Path

from crawler.sources import hccg, hccg_plans

FX = Path(__file__).parent / "fixtures" / "hccg"


def _first_item():
    return hccg.parse_file_list((FX / "d3_list.html").read_bytes())[0]


def test_load_creates_policy_source_and_link(conn, report_pdf):
    item = _first_item()
    counts = hccg_plans.load(conn, item, [("inner.pdf", report_pdf)])
    assert counts == {"policies": 1, "sources": 1, "links": 1, "keywords": 1}
    with conn.cursor() as cur:
        cur.execute("SELECT name, region, agency FROM policy")
        assert cur.fetchone() == (item.title, "新竹市", "新竹市政府")
        cur.execute("SELECT count(*) FROM policy_source")
        assert cur.fetchone()[0] == 1
        cur.execute("SELECT term FROM keyword WHERE owner_type = 'source'")
        assert cur.fetchone()[0] == "BOLD METRIC"


def test_load_splits_a_zip_into_one_source_per_pdf(conn, report_pdf):
    item = _first_item()
    counts = hccg_plans.load(conn, item, [("a.pdf", report_pdf), ("b.pdf", report_pdf)])
    assert counts["sources"] == 2 and counts["links"] == 2 and counts["policies"] == 1


def test_load_is_idempotent(conn, report_pdf):
    item = _first_item()
    hccg_plans.load(conn, item, [("a.pdf", report_pdf)])
    again = hccg_plans.load(conn, item, [("a.pdf", report_pdf)])
    assert again == {"policies": 0, "sources": 0, "links": 0, "keywords": 0}
