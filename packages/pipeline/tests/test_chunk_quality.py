"""Chunk-quality guards: splitter invariants over a varied corpus (A) and the corpus-health gate (B)."""

from __future__ import annotations

import re

import pytest

from pipeline import chunk, quality
from test_chunk import insert_source_markdown

# A varied corpus shaped like what the crawler stores: headed reports, tables, lists, long prose,
# PDF-extractor noise, repeated headings, mixed CJK/Latin. New tricky shapes belong here.
CORPUS = {
    "headed_report": "# 施政報告\n\n## 壹、內政\n\n推動戶政數位化，提升服務效率。\n\n## 貳、外交\n\n深化國際合作。",
    "repeated_heading": "# 報告\n\n## 報告\n\n內容一。\n\n內容二。",
    "table": "## 預算\n\n| 年度 | 金額 |\n| --- | --- |\n" + "\n".join(f"| {y} | {y * 3} |" for y in range(100, 200)),
    "list": "## 重點\n\n" + "\n".join(f"- 第{i}項措施說明" for i in range(80)),
    "long_prose": "。".join(f"第{i}句關於育兒津貼的政策內容" for i in range(400)) + "。",
    "pdf_noise": "推動長照服務。\n\n6\n\n7\n\n一、\n\n擴大社區照顧據點。\n\n- 8",
    "mixed": "## AI 政策\n\nTaiwan AI Action Plan 2.0 推動算力建設。\n\n2025 年目標：培育 AI 人才。",
    "no_heading_tiny": "甲。\n\n乙。\n\n丙。",
    "deep_headings": "# A\n\n## B\n\n### C\n\n#### D\n\n內容在最深層。\n\n## E\n\n回到第二層。",
}


def _meaningful(text: str) -> str:
    return "".join(chunk._MEANINGFUL.findall(text))


@pytest.mark.parametrize("name", sorted(CORPUS))
def test_every_chunk_satisfies_invariants(name):
    for _, heading, body in chunk.split_markdown(CORPUS[name]):
        assert quality.chunk_violations(body, heading) == [], (name, heading, body[:80])


@pytest.mark.parametrize("name", sorted(CORPUS))
def test_no_meaningful_content_is_lost(name):
    """Every block with ≥2 meaningful chars survives into the chunks, in order, never duplicated.

    The noise filter judges a *packed chunk*, so a tiny block (a lone ``一、``) packed beside real prose
    rides along — extra survivors are fine; losing a real block is not.
    """

    text = CORPUS[name]
    blocks = [b.strip() for b in re.split(r"\n\s*\n", text) if b.strip()]
    content = [b for b in blocks if not chunk._heading_level(b) and len(chunk._MEANINGFUL.findall(b)) >= 2]
    joined = _meaningful("".join(body for _, _, body in chunk.split_markdown(text)))
    position = 0
    for block in content:
        found = joined.find(_meaningful(block), position)
        assert found >= 0, (name, block[:40])  # dropped or reordered
        position = found + len(_meaningful(block))
    assert len(joined) <= len(_meaningful(text)), name  # nothing duplicated


@pytest.mark.parametrize("name", sorted(CORPUS))
def test_heading_never_inside_body(name):
    for _, heading, body in chunk.split_markdown(CORPUS[name]):
        assert not re.search(r"^#{1,6}\s", body, re.M), (name, body[:80])  # headings are metadata only


@pytest.mark.parametrize("name", sorted(CORPUS))
def test_splitting_is_deterministic(name):
    assert chunk.split_markdown(CORPUS[name]) == chunk.split_markdown(CORPUS[name])


def test_violations_flag_known_bad_chunks():
    assert quality.chunk_violations("", None) == ["empty body"]
    assert quality.chunk_violations("6", None) == ["noise: fewer than two meaningful characters"]
    assert any("hard_max" in p for p in quality.chunk_violations("字" * 50, None, hard_max=10))
    assert any("heading" in p for p in quality.chunk_violations("安心生養", "安心生養"))
    assert quality.chunk_violations("| a |\n| --- |\n| 1 |", None, hard_max=3) == []  # atomic exempt


# ---- B: corpus-health gate over the DB ----


def test_health_passes_on_clean_corpus(conn):
    insert_source_markdown(conn, CORPUS["headed_report"])
    chunk.chunk(conn)
    report = quality.health(conn)
    assert report["ok"], report["failures"]
    assert report["stats"]["non_markdown_chunks"] == 0


def test_health_fails_on_non_markdown_leak(conn):
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO raw_document (url, source_name, content_hash, mime, raw_text) "
            "VALUES ('https://x/cpi.xml', 'test', md5('x'), 'application/xml', '<v>1</v>') RETURNING id"
        )
        raw_id = cur.fetchone()[0]
        cur.execute("INSERT INTO source (raw_document_id) VALUES (%s) RETURNING id", (raw_id,))
        source_id = cur.fetchone()[0]
        cur.execute(  # simulate a regression that chunked the XML anyway
            "INSERT INTO chunk (owner_type, owner_id, seq, source_paragraph, text) VALUES ('source', %s, 0, 0, '<v>1</v> 數值')",
            (source_id,),
        )
    report = quality.health(conn)
    assert not report["ok"]
    assert any("non-Markdown" in f for f in report["failures"])


def test_health_fails_on_owner_blowup(conn):
    source_id = insert_source_markdown(conn, "內容。")
    with conn.cursor() as cur:
        cur.executemany(
            "INSERT INTO chunk (owner_type, owner_id, seq, source_paragraph, text) VALUES ('source', %s, %s, 0, '正常內容')",
            [(source_id, i) for i in range(30)],
        )
    report = quality.health(conn, max_chunks_per_owner=20)
    assert not report["ok"]
    assert any("produced 30 chunks" in f for f in report["failures"])


def test_health_fails_on_invariant_violation(conn):
    source_id = insert_source_markdown(conn, "內容。")
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO chunk (owner_type, owner_id, seq, source_paragraph, text) VALUES ('source', %s, 0, 0, '6')",
            (source_id,),
        )
    report = quality.health(conn)
    assert not report["ok"]
    assert report["stats"]["invariant_violations"] == 1
