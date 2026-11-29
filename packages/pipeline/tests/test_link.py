import psycopg
import pytest

from crawler.db import connect
from pipeline import link


# --- pure matching (no database) ---------------------------------------------


def _index(*names):
    idx = {name: [i] for i, name in enumerate(names)}
    return idx, sorted(idx, key=len, reverse=True)


def test_longest_name_wins_over_a_nested_name():
    idx, names = _index("全民健康保險法", "保險法", "刑法")
    hits = link.law_ids_in("本制度之法源為全民健康保險法第三十一條，並依刑法處罰。", names, idx)
    assert hits == {idx["全民健康保險法"][0], idx["刑法"][0]}  # 保險法 is only part of the longer name


def test_no_match_returns_empty():
    idx, names = _index("遠洋漁業條例")
    assert link.law_ids_in("與漁業無關的文字", names, idx) == set()
    assert link.law_ids_in("", names, idx) == set()


# --- integration: real tables -------------------------------------------------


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


def _law(cur, name):
    cur.execute("INSERT INTO law (name) VALUES (%s) RETURNING id", (name,))
    return cur.fetchone()[0]


def _bill_source(cur, summary):
    cur.execute(
        "INSERT INTO raw_document (url, source_name, content_hash) VALUES (%s, %s, %s) RETURNING id",
        (f"test://{summary[:8]}", "test", summary),
    )
    raw_id = cur.fetchone()[0]
    cur.execute(
        "INSERT INTO source (raw_document_id, summary) VALUES (%s, %s) RETURNING id",
        (raw_id, summary),
    )
    return cur.fetchone()[0]


def test_link_sources_and_policies_on_real_tables(conn):
    # Scope every assertion to the test's own law ids, so a loaded dictionary that happens to
    # contain an identically-named real law (e.g. the real 遠洋漁業條例) does not fail the test.
    with conn.cursor() as cur:
        nhi_law = _law(cur, "全民健康保險法")
        insurance_law = _law(cur, "保險法")  # nested in the NHI name — must NOT get linked below
        fish_law = _law(cur, "遠洋漁業條例")
        mine = {nhi_law, insurance_law, fish_law}

        bill = _bill_source(cur, "「遠洋漁業條例第十四條之一及第四十七條條文修正草案」案。")

        pilot_src = _bill_source(cur, "本制度之法源為全民健康保險法第三十一條及第三十四條。")
        cur.execute(
            "INSERT INTO policy (name, region) VALUES (%s, %s) RETURNING id",
            ("二代健保補充保險費", "全國"),
        )
        policy = cur.fetchone()[0]
        cur.execute(
            "INSERT INTO policy_source (policy_id, source_id, found_by) VALUES (%s, %s, 'manual')",
            (policy, pilot_src),
        )

    counts = link.run(conn)
    assert counts["source_law"] >= 2 and counts["policy_law"] >= 1

    def law_ids(where: str, arg: int) -> set[int]:
        with conn.cursor() as cur:
            cur.execute(f"SELECT law_id FROM {where}", (arg,))
            return {row[0] for row in cur.fetchall()}

    # the bill links to the law it amends, and to no other law the test inserted
    assert law_ids("source_law WHERE found_by = 'keyword' AND source_id = %s", bill) & mine == {fish_law}

    # the NHI source links to the full law name but NOT the nested 保險法
    assert law_ids("source_law WHERE source_id = %s", pilot_src) & mine == {nhi_law}

    # the policy inherits the law named in its attached source, as a reference/keyword link
    with conn.cursor() as cur:
        cur.execute("SELECT law_id, relation, found_by FROM policy_law WHERE policy_id = %s", (policy,))
        prows = cur.fetchall()
    assert {r[0] for r in prows} & mine == {nhi_law}
    assert all(r[1] == "reference" and r[2] == "keyword" for r in prows if r[0] in mine)

    # re-running finds no new links
    again = link.run(conn)
    assert again["source_law"] == 0 and again["policy_law"] == 0
