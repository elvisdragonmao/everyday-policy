from pathlib import Path

import psycopg
import pytest

from crawler.db import connect
from crawler.html import extract_text
from crawler.sources import ey_policies

FIXTURES = Path(__file__).parent / "fixtures" / "ey_policies"


def _listing() -> str:
    return (FIXTURES / "listing.html").read_text(encoding="utf-8")


def _detail_text() -> str:
    return extract_text((FIXTURES / "detail_food_safety.html").read_bytes())


# --- pure parsing (no network, no database) ----------------------------------


def test_parse_listing_extracts_name_url_and_uuid():
    items = ey_policies.parse_listing(_listing())
    assert len(items) == 3

    food = items[0]
    assert food.name == "《食品安全衛生管理法》修正—強化食安管理 守護全民健康"
    assert food.external_id == "4354a1cb-2831-4249-aabc-539d51809fe3"
    assert food.detail_url == "https://www.ey.gov.tw/Page/5A8A0CB5B41DA11E/" + food.external_id

    # a relative href is made absolute; an already-absolute href is kept
    assert all(i.detail_url.startswith("https://www.ey.gov.tw/Page/") for i in items)


def test_detail_text_is_clean_body():
    text = _detail_text()
    assert "食品安全衛生管理法" in text
    assert "var gaq" not in text  # script dropped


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


def test_load_creates_policy_source_and_link(conn):
    item = ey_policies.parse_listing(_listing())[0]
    counts = ey_policies.load(conn, item, _detail_text())
    assert counts == {"policies": 1, "sources": 1, "links": 1}

    with conn.cursor() as cur:
        cur.execute(
            "SELECT agency, region, url FROM policy WHERE name = %s", (item.name,)
        )
        agency, region, url = cur.fetchone()
        assert (agency, region) == ("行政院", "全國") and url == item.detail_url

        # the detail page is the policy's source, keyed by the stable UUID, linked as 'manual'
        cur.execute(
            """
            SELECT s.external_id, ps.found_by
            FROM policy_source ps
            JOIN source s ON s.id = ps.source_id
            JOIN policy p ON p.id = ps.policy_id
            WHERE p.name = %s
            """,
            (item.name,),
        )
        assert cur.fetchone() == (item.external_id, "manual")


def test_load_is_idempotent(conn):
    item = ey_policies.parse_listing(_listing())[0]
    assert ey_policies.load(conn, item, _detail_text())["policies"] == 1
    again = ey_policies.load(conn, item, _detail_text())
    assert again == {"policies": 0, "sources": 0, "links": 0}
