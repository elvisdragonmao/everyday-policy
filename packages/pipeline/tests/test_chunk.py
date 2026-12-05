"""Paragraph chunking: the splitter (pure) and the DB stage (rollback conn)."""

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


def test_split_one_chunk_per_paragraph():
    md = "第一段內容。\n\n第二段內容。\n\n第三段內容。"
    out = chunk.split_paragraphs(md)
    assert out == [(0, "第一段內容。"), (1, "第二段內容。"), (2, "第三段內容。")]


def test_split_keeps_a_table_block_together():
    md = "前言段落。\n\n| 年度 | 金額 |\n| --- | --- |\n| 114 | 100 |\n\n後記段落。"
    out = chunk.split_paragraphs(md)
    assert len(out) == 3
    table = out[1][1]
    assert table.startswith("| 年度 | 金額 |") and "| 114 | 100 |" in table  # one intact chunk


def test_split_keeps_a_list_block_together():
    md = "標題段。\n\n- 第一項\n- 第二項\n- 第三項"
    out = chunk.split_paragraphs(md)
    assert out[1] == (1, "- 第一項\n- 第二項\n- 第三項")


def test_hard_split_shares_one_source_paragraph():
    long = "。".join(f"第{i}句很長的內容" for i in range(400))  # one huge paragraph
    out = chunk.split_paragraphs(long, hard_max=200)
    assert len(out) > 1
    assert {sp for sp, _ in out} == {0}  # all pieces trace back to paragraph 0
    assert all(len(text) <= 200 for _, text in out)


def test_empty():
    assert chunk.split_paragraphs("") == []


def test_chunk_stage_writes_paragraph_rows(conn):
    insert_source_markdown(conn, "一、前言說明。\n\n二、措施內容。")
    counts = chunk.chunk(conn)
    assert counts == {"owners": 1, "chunks": 2}
    with conn.cursor() as cur:
        cur.execute("SELECT owner_type, seq, source_paragraph, text FROM chunk ORDER BY seq")
        rows = cur.fetchall()
    assert rows == [("source", 0, 0, "一、前言說明。"), ("source", 1, 1, "二、措施內容。")]


def test_chunk_stage_is_idempotent(conn):
    insert_source_markdown(conn, "段一。\n\n段二。")
    chunk.chunk(conn)
    again = chunk.chunk(conn)
    assert again == {"owners": 0, "chunks": 0}
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM chunk")
        assert cur.fetchone()[0] == 2
