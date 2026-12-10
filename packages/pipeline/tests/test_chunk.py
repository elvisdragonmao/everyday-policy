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


def add_social_post(conn, policy_id: int, markdown: str, *, url: str = "https://www.threads.com/post/1") -> int:
    """A non-official source (a Threads post) linked to the policy by keyword, as the crawler does."""

    source_id = insert_source_markdown(conn, markdown, url=url)
    with conn.cursor() as cur:
        cur.execute("UPDATE source SET is_official = false WHERE id = %s", (source_id,))
        cur.execute("INSERT INTO policy_source (policy_id, source_id, found_by) VALUES (%s, %s, 'keyword')",
                    (policy_id, source_id))
    return source_id


def test_packs_small_paragraphs_into_one_chunk():
    out = chunk.split_markdown("甲。\n\n乙。\n\n丙。", target=100, hard_max=200)
    assert out == [(0, "", "甲。\n\n乙。\n\n丙。")]  # merged; no heading, body only


def test_heading_starts_new_chunk_and_is_metadata_not_body():
    out = chunk.split_markdown("## 安心生養\n\n推動育兒津貼。\n\n## 強化托育\n\n擴大公托。", target=100)
    assert out == [(1, "安心生養", "推動育兒津貼。"), (3, "強化托育", "擴大公托。")]
    assert all("安心生養" not in body for _, _, body in out if "推動" not in body)  # heading not in body text


def test_heading_path_is_metadata():
    out = chunk.split_markdown("# 施政報告\n\n## 壹、內政\n\n### 一、民政\n\n推動戶政數位化。", target=100)
    assert out == [(3, "施政報告 > 壹、內政 > 一、民政", "推動戶政數位化。")]


def test_repeated_heading_is_deduped():
    out = chunk.split_markdown("# 報告\n\n## 報告\n\n內容。", target=100)
    assert out == [(2, "報告", "內容。")]  # 報告 > 報告 collapsed


def test_table_block_is_kept_atomic():
    table = "| 年度 | 金額 |\n| --- | --- |\n| 114 | 100 |"
    out = chunk.split_markdown(f"## 預算\n\n{table}", target=5, hard_max=10)
    assert len(out) == 1
    sp, heading, body = out[0]
    assert heading == "預算" and "| 114 | 100 |" in body  # intact, heading is metadata


def test_list_block_is_kept_atomic():
    out = chunk.split_markdown("- 甲\n- 乙\n- 丙", target=2, hard_max=5)
    assert any("- 甲\n- 乙\n- 丙" in body for _, _, body in out)


def test_long_prose_hard_splits_sharing_source_paragraph():
    long = "。".join(f"第{i}句內容" for i in range(300))
    out = chunk.split_markdown(long, target=100, hard_max=120)
    assert len(out) > 1
    assert {sp for sp, _, _ in out} == {0}
    assert all(len(body) <= 120 for _, _, body in out)


def test_stray_number_block_is_dropped_as_noise():
    out = chunk.split_markdown("推動育兒津貼政策說明。\n\n6\n\n擴大公共托育服務。", target=100)
    bodies = [body for _, _, body in out]
    assert all(body.strip() != "6" for body in bodies)  # lone page number dropped
    assert any("推動育兒津貼" in body for body in bodies)


def test_number_only_list_is_kept():
    out = chunk.split_markdown("1. 114\n2. 115\n3. 116", target=2, hard_max=10)
    assert any("1. 114" in body for _, _, body in out)  # atomic list survives the noise filter


def test_empty():
    assert chunk.split_markdown("") == []


def test_chunk_stage_writes_body_and_heading(conn):
    insert_source_markdown(conn, "## 甲\n\n內容一。\n\n## 乙\n\n內容二。")
    assert chunk.chunk(conn) == {"owners": 1, "chunks": 2}
    with conn.cursor() as cur:
        cur.execute("SELECT seq, heading, text FROM chunk ORDER BY seq")
        assert cur.fetchall() == [(0, "甲", "內容一。"), (1, "乙", "內容二。")]


def test_non_markdown_source_is_not_chunked(conn):
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO raw_document (url, source_name, content_hash, mime, raw_text) "
            "VALUES ('https://stats.gov.tw/cpi.xml', 'test', md5('x'), 'application/xml', "
            "'<root><v>1</v><v>2</v></root>') RETURNING id"
        )
        raw_id = cur.fetchone()[0]
        cur.execute("INSERT INTO source (raw_document_id) VALUES (%s)", (raw_id,))
    assert chunk.chunk(conn) == {"owners": 0, "chunks": 0}  # XML stats data excluded
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM chunk")
        assert cur.fetchone()[0] == 0


def test_chunk_stage_is_idempotent(conn):
    insert_source_markdown(conn, "段一。\n\n段二。")
    chunk.chunk(conn)
    assert chunk.chunk(conn) == {"owners": 0, "chunks": 0}
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM chunk")
        assert cur.fetchone()[0] == 1  # both tiny paragraphs packed into one body-only chunk
