import fitz  # PyMuPDF
import psycopg
import pytest

from crawler import pdf
from crawler.db import connect
from crawler.raw import save_raw_document
from crawler.sources import perf_reports

REPORT = perf_reports.Report(
    external_id="test-report-1",
    title="測試機關114年度施政績效報告",
    publisher="測試機關",
    url="test://perf/report-1",
)


def _make_pdf(text: str) -> bytes:
    with fitz.open() as doc:
        page = doc.new_page()
        page.insert_text((72, 72), text)
        return doc.tobytes()


# --- pure extraction (no network, no database) -------------------------------


def test_extract_text_reads_the_pdf_text_layer():
    data = _make_pdf("Performance report 2024 line one")
    text = pdf.extract_text(data)
    assert "Performance report 2024 line one" in text


# --- integration: raw_document -> source --------------------------------------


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


def _save(conn) -> int:
    return save_raw_document(
        conn,
        url=REPORT.url,
        source_name=perf_reports.SOURCE_NAME,
        raw_text="一、 前言 本年度施政重點包含長期照顧與全民健康保險法相關改革。",
        mime="application/pdf",
    )


def test_load_creates_one_report_source(conn):
    counts = perf_reports.load(conn, _save(conn), REPORT)
    assert counts == {"sources": 1}

    with conn.cursor() as cur:
        cur.execute(
            "SELECT publisher, summary FROM source WHERE external_id = %s", (REPORT.external_id,)
        )
        assert cur.fetchone() == ("測試機關", "測試機關114年度施政績效報告")


def test_load_is_idempotent(conn):
    raw_document_id = _save(conn)
    assert perf_reports.load(conn, raw_document_id, REPORT)["sources"] == 1
    assert perf_reports.load(conn, raw_document_id, REPORT)["sources"] == 0
