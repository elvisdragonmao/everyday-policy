from pathlib import Path

import psycopg
import pytest

from crawler.db import connect
from crawler.sources import nhi

FIXTURE = Path(__file__).parent / "fixtures" / "nhi_relevant_laws.html"


def _laws_html() -> str:
    return FIXTURE.read_text(encoding="utf-8")


# --- pure parsing (no database) ----------------------------------------------


def test_law_links_extracts_pcodes_and_dedupes():
    links = nhi.law_links(_laws_html())
    codes = [pcode for pcode, _name in links]
    names = {pcode: name for pcode, name in links}

    assert "L0060001" in codes  # 全民健康保險法 — the Act
    assert "L0060027" in codes  # 全民健康保險扣取及繳納補充保險費辦法 — the supplementary-premium rule
    assert names["L0060001"] == "全民健康保險法"  # leading "1." stripped
    assert len(codes) == len(set(codes))  # per-section repeats deduped by PCode
    assert "回首頁" not in names.values()  # a link with no PCode is ignored


# --- integration: real tables ------------------------------------------------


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


def _own_policy() -> nhi.AgencyPolicy:
    # a test-only policy name so we never collide with the real 補充費 policy in the dev DB
    return nhi.AgencyPolicy(
        name="二代健保補充保險費-nhi-test",
        agency="衛生福利部中央健康保險署",
        region="全國",
        measure_type="社會保險",
        hub_url="test://nhi/hub",
        laws_url="test://nhi/laws",
        publisher="衛生福利部中央健康保險署",
        plain_keywords=["健保"],
    )


def test_load_harvests_authoritative_policy_law(conn):
    # the law must exist in our corpus for the PCode join to resolve
    with conn.cursor() as cur:
        cur.execute("SELECT id FROM law WHERE moj_pcode = %s", ("L0060001",))
        if cur.fetchone() is None:
            cur.execute(
                "INSERT INTO law (moj_pcode, name) VALUES (%s, %s)", ("L0060001", "全民健康保險法")
            )

    policy = _own_policy()
    counts = nhi.load(conn, policy, _laws_html())  # no hub source in this test
    assert counts["policies"] == 1 and counts["policy_law"] >= 1

    with conn.cursor() as cur:
        cur.execute("SELECT id FROM policy WHERE name = %s", (policy.name,))
        policy_id = cur.fetchone()[0]
        cur.execute(
            """
            SELECT l.moj_pcode, pl.found_by, pl.score
            FROM policy_law pl JOIN law l ON l.id = pl.law_id
            WHERE pl.policy_id = %s AND l.moj_pcode = %s
            """,
            (policy_id, "L0060001"),
        )
        pcode, found_by, score = cur.fetchone()
    # 二代健保補充保險費 is now linked to 全民健康保險法 — the link the keyword linker could never make
    assert pcode == "L0060001" and found_by == "keyword" and float(score) == 1.0


def test_load_is_idempotent_on_policy_name(conn):
    with conn.cursor() as cur:
        cur.execute("SELECT id FROM law WHERE moj_pcode = %s", ("L0060001",))
        if cur.fetchone() is None:
            cur.execute(
                "INSERT INTO law (moj_pcode, name) VALUES (%s, %s)", ("L0060001", "全民健康保險法")
            )

    policy = _own_policy()
    first = nhi.load(conn, policy, _laws_html())
    second = nhi.load(conn, policy, _laws_html())
    assert first["policies"] == 1 and second["policies"] == 0  # same policy, not duplicated
    assert second["policy_law"] == 0  # links already present → ON CONFLICT DO NOTHING


def test_nhi_is_registered():
    from crawler.sources import base, registered  # noqa: F401 — import registers "nhi"

    assert base.get("nhi") is nhi.run
    assert "nhi" in base.names()
