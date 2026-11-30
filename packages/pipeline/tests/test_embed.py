import json

import httpx
import psycopg
import pytest

from crawler.db import connect
from pipeline import embed

DIM = 1024


def _handler(request: httpx.Request) -> httpx.Response:
    texts = json.loads(request.content)["texts"]
    # deterministic, non-zero, DIM-wide vectors — enough to exercise the ::vector write
    vectors = [[((len(t) % 7) + 1) / 8.0] * DIM for t in texts]
    return httpx.Response(200, json={"vectors": vectors, "dim": DIM})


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
    return httpx.Client(transport=httpx.MockTransport(_handler))


def test_embed_fills_null_embeddings_with_dim_vectors(conn):
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO chunk (owner_type, owner_id, seq, text) VALUES ('test', 1, 0, %s) RETURNING id",
            ("新竹先導公車試辦計畫",),
        )
        chunk_id = cur.fetchone()[0]

    with _client() as client:
        result = embed.embed_chunks(conn, client=client, commit_each_batch=False)
    assert result["embedded"] >= 1

    with conn.cursor() as cur:
        cur.execute("SELECT vector_dims(embedding) FROM chunk WHERE id = %s", (chunk_id,))
        assert cur.fetchone()[0] == DIM


def test_embed_is_idempotent(conn):
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO chunk (owner_type, owner_id, seq, text) VALUES ('test', 2, 0, %s) RETURNING id",
            ("食品安全衛生管理法",),
        )
        chunk_id = cur.fetchone()[0]

    with _client() as client:
        embed.embed_chunks(conn, client=client, commit_each_batch=False)
        with conn.cursor() as cur:
            cur.execute("SELECT embedding FROM chunk WHERE id = %s", (chunk_id,))
            after_first = cur.fetchone()[0]
        # second pass must not touch an already-embedded chunk
        embed.embed_chunks(conn, client=client, commit_each_batch=False)
        with conn.cursor() as cur:
            cur.execute("SELECT embedding FROM chunk WHERE id = %s", (chunk_id,))
            after_second = cur.fetchone()[0]
    assert after_first == after_second


def test_rebuild_index_drops_and_recreates_the_hnsw_index(conn):
    def index_exists() -> bool:
        with conn.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_indexes WHERE indexname = %s", (embed.VECTOR_INDEX,))
            return cur.fetchone() is not None

    assert index_exists()  # created by migration 0004
    embed.drop_vector_index(conn)
    assert not index_exists()
    embed.create_vector_index(conn)
    assert index_exists()  # restored, so the table is left as the migration intends
