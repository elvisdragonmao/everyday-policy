"""Heading-aware, target-sized chunking: the splitter (pure) and the DB stage (rollback conn)."""

from __future__ import annotations

from pipeline import chunk


def insert_source_markdown(conn, markdown: str, *, url: str = "https://example.gov.tw/doc") -> int:
    """Insert a raw_document + source with the given Markdown body; return the source id."""

    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO raw_document (url, source_name, content_hash, mime, raw_text) "
            "VALUES (%s, 'test', md5(%s), 'text/markdown', %s) RETURNING id",
            (url, markdown, markdown),
        )
        raw_id = cur.fetchone()[0]
        cur.execute("INSERT INTO source (raw_document_id) VALUES (%s) RETURNING id", (raw_id,))
        return cur.fetchone()[0]


def test_packs_small_paragraphs_into_one_chunk():
    out = chunk.split_markdown("甲。\n\n乙。\n\n丙。", target=100, hard_max=200)
    assert out == [(0, "甲。\n\n乙。\n\n丙。")]  # merged, not one-per-sentence


def test_heading_starts_new_chunk():
    out = chunk.split_markdown("## 安心生養\n\n推動育兒津貼。\n\n## 強化托育\n\n擴大公托。", target=100)
    assert out == [(1, "安心生養\n\n推動育兒津貼。"), (3, "強化托育\n\n擴大公托。")]


def test_heading_path_is_prefixed_for_context():
    out = chunk.split_markdown("# 施政報告\n\n## 壹、內政\n\n### 一、民政\n\n推動戶政數位化。", target=100)
    assert out == [(3, "施政報告 > 壹、內政 > 一、民政\n\n推動戶政數位化。")]


def test_table_block_is_kept_atomic():
    table = "| 年度 | 金額 |\n| --- | --- |\n| 114 | 100 |"
    out = chunk.split_markdown(f"## 預算\n\n{table}", target=5, hard_max=10)  # tiny limits, still intact
    assert len(out) == 1
    assert "| 114 | 100 |" in out[0][1] and out[0][1].startswith("預算")


def test_list_block_is_kept_atomic():
    out = chunk.split_markdown("- 甲\n- 乙\n- 丙", target=2, hard_max=5)
    assert any("- 甲\n- 乙\n- 丙" in text for _, text in out)


def test_long_prose_hard_splits_sharing_source_paragraph():
    long = "。".join(f"第{i}句內容" for i in range(300))
    out = chunk.split_markdown(long, target=100, hard_max=120)
    assert len(out) > 1
    assert {sp for sp, _ in out} == {0}
    assert all(len(text) <= 120 for _, text in out)


def test_empty():
    assert chunk.split_markdown("") == []


def test_chunk_stage_writes_rows(conn):
    insert_source_markdown(conn, "## 甲\n\n內容一。\n\n## 乙\n\n內容二。")
    assert chunk.chunk(conn) == {"owners": 1, "chunks": 2}
    with conn.cursor() as cur:
        cur.execute("SELECT owner_type, seq, text FROM chunk ORDER BY seq")
        assert cur.fetchall() == [("source", 0, "甲\n\n內容一。"), ("source", 1, "乙\n\n內容二。")]


def test_chunk_stage_is_idempotent(conn):
    insert_source_markdown(conn, "段一。\n\n段二。")
    chunk.chunk(conn)
    assert chunk.chunk(conn) == {"owners": 0, "chunks": 0}
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM chunk")
        assert cur.fetchone()[0] == 1  # both tiny paragraphs packed into one chunk
