import json

import httpx
import psycopg
import pytest

from crawler.db import connect
from pipeline import search

DIM = 1024
QUERY_VEC = [0.03125] * DIM  # the "query" embedding the fake sidecar returns
NEAR = "[" + ",".join(["0.03125"] * DIM) + "]"  # identical -> cosine-nearest
FAR = "[" + ",".join(["-0.03125"] * DIM) + "]"  # opposite -> farthest


# --- pure fusion (no database) -----------------------------------------------


def test_rrf_rewards_appearing_high_in_both_lists():
    fused = search.reciprocal_rank_fusion([[10, 20, 30], [30, 40, 10]])
    order = [key for key, _ in fused]
    # 10 and 30 appear in both lists, so they outrank the single-list 20 and 40
    assert set(order[:2]) == {10, 30}
    assert order[-1] in {20, 40}


# --- integration: fusion over real chunks ------------------------------------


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


def _client() -> httpx.Client:
    def handler(request: httpx.Request) -> httpx.Response:
        texts = json.loads(request.content)["texts"]
        return httpx.Response(200, json={"vectors": [QUERY_VEC for _ in texts], "dim": DIM})

    return httpx.Client(transport=httpx.MockTransport(handler))


# Retrieval is now per owner type, so the test chunks must carry a real retrieved type ('policy')
# rather than a synthetic one; collision-proof owner ids keep them distinguishable from real rows.
_KW_ID = 900000001
_VEC_ID = 900000002


def test_hybrid_combines_a_keyword_hit_and_a_vector_hit(conn):
    # A keyword unique to this test so the assertion holds whatever else is in the chunk table.
    with conn.cursor() as cur:
        # keyword-only: matches 牙科 but its vector is far from the query
        cur.execute(
            "INSERT INTO chunk (owner_type, owner_id, seq, text, embedding) VALUES ('policy', %s, 0, %s, %s::vector)",
            (_KW_ID, "牙科保健服務示範計畫", FAR),
        )
        cur.execute(
            # vector-only: unrelated words, but its vector equals the query (cosine-nearest)
            "INSERT INTO chunk (owner_type, owner_id, seq, text, embedding) VALUES ('policy', %s, 0, %s, %s::vector)",
            (_VEC_ID, "與該關鍵字無關的內容", NEAR),
        )

    with _client() as client:
        hits = search.hybrid_search(conn, "牙科", client=client, limit=10, per_type=50)

    ids = {h.owner_id for h in hits if h.owner_id in (_KW_ID, _VEC_ID)}
    # fusion surfaces both the keyword match and the semantically-near chunk
    assert ids == {_KW_ID, _VEC_ID}
