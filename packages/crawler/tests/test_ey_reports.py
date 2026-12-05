"""行政院施政方針與報告 (dataset 98, A4) loader against the real schema.

The report body is a PDF, so the test generates a small one (ASCII — builtin fonts have no CJK) with
one bold run, and feeds it to load() directly (the network fetch is run()'s job). DB-backed via the
rollback conn fixture; skipped when no database is reachable.
"""

from __future__ import annotations

import datetime

import pymupdf

from crawler.sources import ey_reports

URL = "https://www.ey.gov.tw/File/ABCD1234EF567890"
RECORD = {"標題": "114年度施政報告", "上版日期": "115-11-03", "相關檔案": URL}


def _report_pdf() -> bytes:
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "annual governance report body text", fontname="helv", fontsize=12)
    page.insert_text((72, 100), "KEY PERFORMANCE INDICATOR", fontname="hebo", fontsize=12)  # bold
    data = doc.tobytes()
    doc.close()
    return data


def test_stores_report_source_event_and_bold_keywords(conn):
    counts = ey_reports.load(conn, RECORD, [(URL, _report_pdf())])
    assert counts == {"sources": 1, "events": 1, "keywords": 1}
    with conn.cursor() as cur:
        cur.execute(
            "SELECT r.raw_text, s.published_at, s.summary FROM source s "
            "JOIN raw_document r ON r.id = s.raw_document_id WHERE s.external_id = %s",
            (URL,),
        )
        raw_text, published_at, summary = cur.fetchone()
        assert "annual governance report body text" in raw_text
        assert published_at == datetime.date(2026, 11, 3)
        assert summary == "114年度施政報告"

        cur.execute("SELECT stage, date FROM policy_event")
        assert cur.fetchone() == ("施政報告", datetime.date(2026, 11, 3))

        cur.execute("SELECT term FROM keyword WHERE owner_type = 'source'")
        assert cur.fetchone()[0] == "KEY PERFORMANCE INDICATOR"


def test_is_idempotent(conn):
    pdf_bytes = _report_pdf()
    ey_reports.load(conn, RECORD, [(URL, pdf_bytes)])
    again = ey_reports.load(conn, RECORD, [(URL, pdf_bytes)])
    assert again == {"sources": 0, "events": 0, "keywords": 0}
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM source")
        assert cur.fetchone()[0] == 1
        cur.execute("SELECT count(*) FROM keyword")
        assert cur.fetchone()[0] == 1
