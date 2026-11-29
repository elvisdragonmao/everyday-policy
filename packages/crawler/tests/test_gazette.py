import datetime
import io
import zipfile
from pathlib import Path

import psycopg
import pytest

from crawler.db import connect
from crawler.sources import gazette

FIXTURE = Path(__file__).parent / "fixtures" / "gazette" / "115-11-27.xml"


def _xml_bytes() -> bytes:
    return FIXTURE.read_bytes()


# --- pure parsing (no network, no database) ----------------------------------


def test_read_zip_extracts_the_xml_member():
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("115-11-27/115-11-27.xml", _xml_bytes())
        archive.writestr("115-11-27/169781.pdf", b"%PDF-1.4 dummy")
    xml = gazette.read_zip(buffer.getvalue())
    assert b"<Gazette>" in xml


def test_parse_records_count_and_dates():
    records = list(gazette.parse_records(_xml_bytes()))
    assert len(records) == 8
    # every record's publish date converts from ROC to 2026-11-27
    assert all(r.published_at == datetime.date(2026, 11, 27) for r in records)


def test_parse_final_order_record():
    record = next(r for r in gazette.parse_records(_xml_bytes()) if r.meta_id == "169781")
    assert record.publisher == "財政部"
    assert record.is_draft_notice is False
    assert record.comment_deadline is None
    assert record.gazette_id == "台財庫字第11503765340號"
    assert record.raw["Cake"] == "4C5"  # full record is preserved


def test_parse_draft_preannouncement_record():
    record = next(r for r in gazette.parse_records(_xml_bytes()) if r.meta_id == "169788")
    assert record.is_draft_notice is True
    assert record.comment_deadline == datetime.date(2027, 1, 26)
    assert record.comment_days == 60


# --- integration: fixture -> database (Task 4 "done when") --------------------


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


def test_load_inserts_eight_sources_with_converted_dates(conn):
    counts = gazette.load(conn, _xml_bytes())
    assert counts == {"records": 8, "sources": 8}

    with conn.cursor() as cur:
        cur.execute(
            "SELECT count(*), count(*) FILTER (WHERE published_at = %s) FROM source WHERE publisher IS NOT NULL",
            (datetime.date(2026, 11, 27),),
        )
        total, dated = cur.fetchone()
        assert total == 8
        assert dated == 8

    # re-loading the same day is idempotent: no new sources
    again = gazette.load(conn, _xml_bytes())
    assert again == {"records": 8, "sources": 0}
