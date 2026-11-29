import datetime
import io
import json
import zipfile
from pathlib import Path

import psycopg
import pytest

from crawler.db import connect
from crawler.raw import save_raw_document
from crawler.sources import moj_law

FIXTURE = Path(__file__).parent / "fixtures" / "moj" / "sample_chlaw.json"


def _load_fixture() -> dict:
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


# --- pure parsing (no network, no database) ----------------------------------


def test_pcode_from_url():
    assert moj_law._pcode_from_url("https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=L0060001") == "L0060001"
    assert moj_law._pcode_from_url("https://law.moj.gov.tw/LawClass/LawAll.aspx") is None
    assert moj_law._pcode_from_url("") is None


def test_parse_moj_date():
    assert moj_law._parse_moj_date("20230628") == datetime.date(2023, 6, 28)
    assert moj_law._parse_moj_date("") is None
    assert moj_law._parse_moj_date("2023") is None
    assert moj_law._parse_moj_date("20231301") is None  # month 13


def test_parse_laws_maps_fields_and_keeps_only_real_articles():
    laws = list(moj_law.parse_laws(_load_fixture()))
    assert len(laws) == 2

    nhi = next(law for law in laws if law.name == "全民健康保險法")
    assert nhi.moj_pcode == "L0060001"
    assert nhi.level == "法律"
    assert nhi.last_amended == datetime.date(2023, 6, 28)
    assert nhi.abandoned is False
    # the "C" chapter heading is dropped; only the two "A" articles remain
    assert [article.article_no for article in nhi.articles] == ["第 1 條", "第 2 條"]
    assert nhi.articles[0].text.startswith("為增進全體國民健康")


def test_read_zip_handles_bom_and_json_member():
    body = ("﻿" + json.dumps(_load_fixture(), ensure_ascii=False)).encode("utf-8")
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("ChLaw.json", body)
        archive.writestr("schema.csv", "name,title\n")
    data = moj_law.read_zip(buffer.getvalue())
    assert data["Laws"][0]["LawName"] == "全民健康保險法"


# --- integration: fixture -> database -> query back (Task 3 "done when") ------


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


def test_load_inserts_law_and_articles(conn):
    raw_id = save_raw_document(
        conn,
        url="test://moj/sample_chlaw.json",
        source_name="test",
        raw_json=_load_fixture(),
    )
    counts = moj_law.load(conn, raw_id)
    assert counts == {"laws": 2, "articles": 3}

    with conn.cursor() as cur:
        cur.execute("SELECT id, level, last_amended FROM law WHERE moj_pcode = %s", ("L0060001",))
        law_id, level, last_amended = cur.fetchone()
        assert level == "法律"
        assert last_amended == datetime.date(2023, 6, 28)

        cur.execute(
            "SELECT article_no FROM law_article WHERE law_id = %s ORDER BY article_no",
            (law_id,),
        )
        article_nos = [row[0] for row in cur.fetchall()]
        assert article_nos == ["第 1 條", "第 2 條"]
