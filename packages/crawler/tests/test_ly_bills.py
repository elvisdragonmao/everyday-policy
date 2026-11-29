import copy
import json
from pathlib import Path

import psycopg
import pytest

from crawler.db import connect
from crawler.raw import save_raw_document
from crawler.sources import ly_bills

FIXTURE = Path(__file__).parent / "fixtures" / "ly_bills" / "sample_bills.json"


def _data() -> dict:
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


# --- pure parsing (no network, no database) ----------------------------------


def test_parse_skips_records_without_a_bill_no():
    bills = list(ly_bills.parse_bills(_data()))
    assert len(bills) == 2  # the third fixture record has an empty billNo


def test_parse_prefers_pdf_url_then_falls_back_to_doc_url():
    by_no = {b.bill_no: b for b in ly_bills.parse_bills(_data())}
    assert by_no["202110002450000"].link.endswith("LCEWA01_110101_00006.pdf")
    assert by_no["201110005100000"].link.endswith("LCEWA01_110102_00011.doc")  # no pdfUrl
    assert by_no["201110005100000"].org == "行政院"


# --- integration: fixture -> database -----------------------------------------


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


def _save(conn, data) -> int:
    return save_raw_document(
        conn,
        url=f"{ly_bills.BILLS_JSON_URL}?term=11&fileType=json",
        source_name=ly_bills.SOURCE_NAME,
        raw_json=data,
        mime="application/json",
    )


def test_load_inserts_bill_sources_with_external_id_and_status_events(conn):
    counts = ly_bills.load(conn, _save(conn, _data()))
    assert counts == {"bills": 2, "sources": 2, "events": 2}

    with conn.cursor() as cur:
        # billNo is stored as external_id, document link on the source
        cur.execute("SELECT link, publisher FROM source WHERE external_id = %s", ("201110005100000",))
        link, publisher = cur.fetchone()
        assert publisher == "行政院" and link.endswith(".doc")

        # the status is a source-anchored, dateless policy_event (the Task-4 anchor)
        cur.execute(
            """
            SELECT pe.stage
            FROM policy_event pe
            JOIN source s ON s.id = pe.source_id
            WHERE s.external_id = %s AND pe.date IS NULL
                  AND pe.policy_id IS NULL AND pe.law_id IS NULL
            """,
            ("202110002450000",),
        )
        assert cur.fetchone()[0] == "交付審查"


def test_load_is_idempotent(conn):
    raw_document_id = _save(conn, _data())
    assert ly_bills.load(conn, raw_document_id)["sources"] == 2
    again = ly_bills.load(conn, raw_document_id)
    assert again == {"bills": 2, "sources": 0, "events": 0}


def test_reload_updates_a_changed_status_in_place(conn):
    ly_bills.load(conn, _save(conn, _data()))

    moved = copy.deepcopy(_data())
    moved["dataList"][0]["billStatus"] = "三讀通過"  # the bill advanced
    counts = ly_bills.load(conn, _save(conn, moved))  # new content_hash -> new raw_document

    assert counts == {"bills": 2, "sources": 0, "events": 0}  # no new rows
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT pe.stage, count(*)
            FROM policy_event pe
            JOIN source s ON s.id = pe.source_id
            WHERE s.external_id = %s
            GROUP BY pe.stage
            """,
            ("202110002450000",),
        )
        rows = cur.fetchall()
    assert rows == [("三讀通過", 1)]  # exactly one event, updated in place
