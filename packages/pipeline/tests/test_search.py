import psycopg
import pytest

from crawler.db import connect
from pipeline import search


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


def test_bm25_finds_a_chunk_by_a_chinese_keyword_with_a_label(conn):
    with conn.cursor() as cur:
        # a real owner so the hit resolves to a human label
        cur.execute("INSERT INTO policy (name, region) VALUES ('新竹先導公車', '新竹市') RETURNING id")
        policy_id = cur.fetchone()[0]
        cur.execute(
            "INSERT INTO chunk (owner_type, owner_id, seq, text) VALUES ('policy', %s, 0, %s)",
            (policy_id, "新竹先導公車試辦計畫擴大服務路線，班距縮短為二十分鐘。"),
        )

    hits = search.keyword_search(conn, "公車", limit=20)

    mine = [h for h in hits if h.owner_type == "policy" and h.owner_id == policy_id]
    assert len(mine) == 1
    hit = mine[0]
    assert hit.score > 0
    assert hit.label == "新竹先導公車"  # resolved from the policy row
    assert "公車" in hit.text


def test_no_match_returns_empty(conn):
    # The query is tokenized with the index's analyzer, so a "no match" query must have no token in
    # the corpus — latin gibberish, not a Chinese phrase (whose common words would match).
    assert search.keyword_search(conn, "qwertyzxcvbnm", limit=5) == []


def test_rollup_takes_each_policy_best_chunk_score():
    # fused chunk scores (chunk_id -> score); chunks 1,2 are policy A's evidence, 3 is policy B's
    fused = [(1, 0.9), (2, 0.5), (3, 0.4), (99, 0.3)]  # 99 maps to no policy (e.g. a law chunk)
    mapping = [(1, 10), (2, 10), (3, 20)]  # chunk -> policy_id
    ranked = search.rollup_to_policies(fused, mapping)
    # policy 10 scored by its best chunk (0.9, chunk 1), policy 20 by chunk 3; unmapped chunk ignored
    assert ranked == [(10, 0.9, 1), (20, 0.4, 3)]


def test_rollup_ignores_chunks_with_no_fused_score():
    fused = [(1, 0.7)]
    mapping = [(1, 10), (2, 10)]  # chunk 2 was not in the fused list
    assert search.rollup_to_policies(fused, mapping) == [(10, 0.7, 1)]
