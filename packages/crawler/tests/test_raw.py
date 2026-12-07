"""raw_document persistence against the real schema.

Uses the rollback ``conn`` fixture (tests/conftest.py): it starts from an empty slate and never
persists. Skipped automatically when no database is reachable (CI without a Postgres service).
"""

from __future__ import annotations

from crawler.raw import content_hash, save_raw_document


def test_content_hash_is_stable_and_sensitive():
    assert content_hash(b"abc") == content_hash(b"abc")
    assert content_hash(b"abc") != content_hash(b"abd")


def test_save_text_inserts_one_row(conn):
    row_id = save_raw_document(
        conn,
        url="https://example.gov.tw/doc",
        source_name="test-source",
        raw_text="先導公車試辦計畫",
    )
    with conn.cursor() as cur:
        cur.execute(
            "SELECT url, source_name, raw_text, content_hash FROM raw_document WHERE id = %s",
            (row_id,),
        )
        url, source_name, raw_text, digest = cur.fetchone()
    assert (url, source_name, raw_text) == ("https://example.gov.tw/doc", "test-source", "先導公車試辦計畫")
    assert digest == content_hash("先導公車試辦計畫".encode("utf-8"))


def test_same_url_and_content_is_deduped(conn):
    first = save_raw_document(conn, url="https://example.gov.tw/a", source_name="s", raw_text="同樣內容")
    second = save_raw_document(conn, url="https://example.gov.tw/a", source_name="s", raw_text="同樣內容")
    assert first == second
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM raw_document")
        assert cur.fetchone()[0] == 1


def test_json_stored_as_jsonb(conn):
    row_id = save_raw_document(
        conn,
        url="https://example.gov.tw/api/1",
        source_name="json-source",
        raw_json={"標題": "測試", "內容": "一二三"},
    )
    with conn.cursor() as cur:
        cur.execute("SELECT raw_json->>'標題' FROM raw_document WHERE id = %s", (row_id,))
        assert cur.fetchone()[0] == "測試"
