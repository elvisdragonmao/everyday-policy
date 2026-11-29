from pathlib import Path

import httpx
import psycopg
import pytest

from crawler.db import connect
from crawler.http import HttpClient
from crawler.sources import pilots

FIXTURES = Path(__file__).parent / "fixtures" / "pilots"

# Each curated source link -> the fixture page served in its place (no network in tests).
PAGES = {
    "https://www.mohw.gov.tw/cp-2704-40240-1.html": "nhi_mohw.html",
    "https://n.yam.com/Article/20241212502448": "hccg_yam.html",
    "https://www.storm.mg/article/4886260": "hccg_storm.html",
}


def _handler(request: httpx.Request) -> httpx.Response:
    name = PAGES.get(str(request.url))
    if name is None:
        return httpx.Response(404)
    body = (FIXTURES / name).read_bytes()
    return httpx.Response(200, content=body, headers={"content-type": "text/html"})


@pytest.fixture
def client() -> HttpClient:
    # min_interval=0 so the per-host limiter does not sleep between the two hccg sources.
    return HttpClient(min_interval=0.0, transport=httpx.MockTransport(_handler))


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


def test_fetch_stores_each_source_as_raw_document_text(client, conn):
    pilot = pilots.PILOTS["hccg"]
    stored = pilots.fetch(client, conn, pilot)
    assert set(stored) == {s.link for s in pilot.sources}

    with conn.cursor() as cur:
        cur.execute(
            "SELECT raw_text, mime FROM raw_document WHERE id = %s",
            (stored["https://n.yam.com/Article/20241212502448"],),
        )
        raw_text, mime = cur.fetchone()
    assert mime == "text/html"
    assert "先導公車將於12月13日正式營運" in raw_text
    assert "<script" not in raw_text  # markup stripped, visible text kept


def test_load_creates_policy_sources_and_manual_links(client, conn):
    pilot = pilots.PILOTS["hccg"]
    stored = pilots.fetch(client, conn, pilot)
    counts = pilots.load(conn, pilot, stored)
    assert counts == {"policies": 1, "sources": 2, "links": 2}

    with conn.cursor() as cur:
        cur.execute(
            "SELECT id, agency, region, measure_type FROM policy WHERE name = %s",
            (pilot.name,),
        )
        policy_id, agency, region, measure_type = cur.fetchone()
        assert (agency, region, measure_type) == ("新竹市政府", "新竹市", "大眾運輸")

        # the policy's sources are reachable through policy_source, all marked 'manual'
        cur.execute(
            """
            SELECT s.publisher, s.is_official, ps.found_by
            FROM policy_source ps
            JOIN source s ON s.id = ps.source_id
            WHERE ps.policy_id = %s
            ORDER BY s.publisher
            """,
            (policy_id,),
        )
        rows = cur.fetchall()
    assert [r[2] for r in rows] == ["manual", "manual"]
    assert {r[0] for r in rows} == {"蕃新聞（轉載新竹市政府新聞稿）", "風傳媒"}
    assert all(r[1] is False for r in rows)  # both hccg sources are non-official


def test_load_is_idempotent(client, conn):
    pilot = pilots.PILOTS["nhi"]
    stored = pilots.fetch(client, conn, pilot)

    first = pilots.load(conn, pilot, stored)
    assert first == {"policies": 1, "sources": 1, "links": 1}

    # re-fetch hits raw_document's (url, content_hash) dedup; re-load adds no rows
    again = pilots.load(conn, pilot, pilots.fetch(client, conn, pilot))
    assert again == {"policies": 0, "sources": 0, "links": 0}
