"""The shared report-PDF store (crawler.sources.report), against the real schema.

DB-backed via the rollback conn fixture; skipped when no database is reachable.
"""

from __future__ import annotations

import datetime

from crawler.sources import report

URL = "https://example.gov.tw/download/report.pdf"


def test_store_pdf_writes_source_and_bold_keywords_no_event(conn, report_pdf):
    counts = report.store_pdf(
        conn, url=URL, source_name="test-report", data=report_pdf, publisher="測試部", summary="114年度報告"
    )
    assert counts == {"sources": 1, "events": 0, "links": 0, "keywords": 1}
    with conn.cursor() as cur:
        cur.execute(
            "SELECT s.publisher, s.summary, r.raw_text, r.mime FROM source s "
            "JOIN raw_document r ON r.id = s.raw_document_id WHERE s.external_id = %s",
            (URL,),
        )
        publisher, summary, raw_text, mime = cur.fetchone()
        assert (publisher, summary, mime) == ("測試部", "114年度報告", "application/pdf")
        assert "annual report body text" in raw_text
        cur.execute("SELECT term FROM keyword WHERE owner_type = 'source'")
        assert cur.fetchone()[0] == "BOLD METRIC"
        cur.execute("SELECT count(*) FROM policy_event")
        assert cur.fetchone()[0] == 0


def test_store_pdf_adds_event_when_stage_given(conn, report_pdf):
    counts = report.store_pdf(
        conn,
        url=URL,
        source_name="test-report",
        data=report_pdf,
        publisher="測試部",
        published_at=datetime.date(2026, 11, 3),
        stage="施政報告",
    )
    assert counts["events"] == 1
    with conn.cursor() as cur:
        cur.execute("SELECT stage, date FROM policy_event")
        assert cur.fetchone() == ("施政報告", datetime.date(2026, 11, 3))


def test_store_pdf_is_idempotent(conn, report_pdf):
    report.store_pdf(conn, url=URL, source_name="test-report", data=report_pdf, publisher="測試部")
    again = report.store_pdf(conn, url=URL, source_name="test-report", data=report_pdf, publisher="測試部")
    assert again == {"sources": 0, "events": 0, "links": 0, "keywords": 0}
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM source")
        assert cur.fetchone()[0] == 1
