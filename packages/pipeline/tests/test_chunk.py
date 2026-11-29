import psycopg
import pytest

from crawler.db import connect
from pipeline import chunk


# --- pure splitting (no database) --------------------------------------------


def test_split_empty_is_no_chunks():
    assert chunk.split_text("") == []
    assert chunk.split_text("   ") == []


def test_split_short_text_is_one_chunk():
    assert chunk.split_text("新竹先導公車試辦計畫。") == ["新竹先導公車試辦計畫。"]


def test_split_packs_to_size_and_never_exceeds_hard_max():
    text = "。".join(f"第{i}條內容說明文字資料" for i in range(200)) + "。"
    pieces = chunk.split_text(text, target=120, hard_max=150)
    assert len(pieces) > 1
    assert all(len(p) <= 150 for p in pieces)
    assert "".join(pieces) == text  # nothing dropped or duplicated


def test_split_hard_splits_a_run_with_no_breaks():
    text = "字" * 1200  # no sentence terminators at all
    pieces = chunk.split_text(text, target=450, hard_max=500)
    assert all(len(p) <= 500 for p in pieces)
    assert "".join(pieces) == text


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


def test_chunk_writes_rows_for_a_law_article_and_is_idempotent(conn):
    with conn.cursor() as cur:
        cur.execute("INSERT INTO law (name) VALUES ('測試法') RETURNING id")
        law_id = cur.fetchone()[0]
        cur.execute(
            "INSERT INTO law_article (law_id, article_no, text) VALUES (%s, %s, %s) RETURNING id",
            (law_id, "第 1 條", "本法所稱先導公車，指試辦性質之電動公車路線。" * 3),
        )
        article_id = cur.fetchone()[0]

    chunk.chunk(conn)
    with conn.cursor() as cur:
        cur.execute(
            "SELECT count(*) FROM chunk WHERE owner_type = 'law_article' AND owner_id = %s",
            (article_id,),
        )
        first = cur.fetchone()[0]
    assert first >= 1

    chunk.chunk(conn)  # re-run adds nothing for an already-chunked owner
    with conn.cursor() as cur:
        cur.execute(
            "SELECT count(*) FROM chunk WHERE owner_type = 'law_article' AND owner_id = %s",
            (article_id,),
        )
        assert cur.fetchone()[0] == first
