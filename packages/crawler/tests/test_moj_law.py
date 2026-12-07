"""全國法規資料庫 loader: ZIP reading, parsing, Markdown (pure) and loading (DB-backed, rolled back).

``fixtures/moj/sample_chlaw.json`` is the teammate's trimmed sample of the real ChLaw.json; the
extra laws below are synthetic and cover a repealed law, 之-articles, bare numbers and headings.
"""

from __future__ import annotations

import io
import json
import zipfile
from datetime import date
from pathlib import Path

import pytest

from crawler.sources import moj_law

SAMPLE = json.loads((Path(__file__).parent / "fixtures" / "moj" / "sample_chlaw.json").read_text("utf-8"))

REPEALED = {
    "LawLevel": "命令",
    "LawName": "測試辦法",
    "LawURL": "https://law.moj.gov.tw/LawClass/LawAll.aspx?PCode=x0000001",
    "LawModifiedDate": "20200101",
    "LawAbandonNote": "廢",
    "LawForeword": "",
    "LawArticles": [
        {"ArticleType": "C", "ArticleNo": "", "ArticleContent": "   第 一 章 總則"},
        {"ArticleType": "C", "ArticleNo": "", "ArticleContent": " 第 一 節 通則"},
        {"ArticleType": "A", "ArticleNo": "第 10-2 條", "ArticleContent": "第一項\r\n第二項"},
        {"ArticleType": "A", "ArticleNo": "3", "ArticleContent": "沒有「第」字的條號"},
        {"ArticleType": "A", "ArticleNo": "附表", "ArticleContent": "無法對應條號"},
    ],
}


def _zip(data: dict) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("ChLaw.json", "﻿" + json.dumps(data, ensure_ascii=False))
        archive.writestr("schema.csv", "欄位,說明")
    return buffer.getvalue()


def test_article_code():
    assert moj_law.article_code("第 1 條") == "1"
    assert moj_law.article_code("第 10-2 條") == "10-2"
    assert moj_law.article_code("12") == "12"
    assert moj_law.article_code("附表") is None
    assert moj_law.article_code("") is None


def test_read_zip_handles_the_bom():
    assert moj_law.read_zip(_zip(SAMPLE))["Laws"][0]["LawName"] == "全民健康保險法"


def test_parse_laws_keeps_articles_only_with_their_codes():
    laws = {law.pcode: law for law in moj_law.parse_laws({"Laws": [*SAMPLE["Laws"], REPEALED]})}
    nhi = laws["L0060001"]
    assert (nhi.name, nhi.level, nhi.last_amended, nhi.abandoned) == ("全民健康保險法", "法律", date(2023, 6, 28), False)
    assert [a.code for a in nhi.articles] == ["1", "2"]
    repealed = laws["X0000001"]  # PCode= with a lower-case code, normalized
    assert repealed.abandoned is True
    assert [(a.code, a.text) for a in repealed.articles] == [("10-2", "第一項\n第二項"), ("3", "沒有「第」字的條號")]


def test_parse_laws_skips_entries_without_a_pcode():
    assert list(moj_law.parse_laws({"Laws": [{"LawName": "無網址", "LawURL": ""}]})) == []


def test_to_markdown_follows_the_plan():
    assert moj_law.to_markdown(REPEALED) == (
        "# 測試辦法\n\n## 第 一 章 總則\n\n### 第 一 節 通則\n\n"
        "**第 10-2 條**\n\n第一項\n第二項\n\n**3**\n\n沒有「第」字的條號\n\n**附表**\n\n無法對應條號\n"
    )


class _Response:
    def __init__(self, content: bytes, status_code: int = 200):
        self.content, self.status_code = content, status_code


class _Client:
    def __init__(self, *responses: _Response):
        self.responses = list(responses)

    def get(self, _url):
        return self.responses.pop(0)


def test_download_retries_a_reply_that_is_not_a_zip():
    busy = _Response("由於另一個處理序正在使用檔案".encode())
    assert moj_law.download(_Client(busy, _Response(_zip(SAMPLE))), "u", wait_s=0)["Laws"]


def test_download_gives_up_after_the_attempts():
    busy = _Response("由於另一個處理序正在使用檔案".encode())
    with pytest.raises(RuntimeError, match="did not return a ZIP"):
        moj_law.download(_Client(busy, busy), "u", attempts=2, wait_s=0)


def _articles(conn, pcode: str) -> list[tuple[str, str]]:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT a.article_no, a.text FROM law_article a JOIN law l ON l.id = a.law_id "
            "WHERE l.moj_pcode = %s ORDER BY a.article_no",
            (pcode,),
        )
        return cur.fetchall()


def test_load_stores_laws_articles_and_one_raw_document_each(conn):
    counts = moj_law.load(conn, moj_law.parse_laws({"Laws": [*SAMPLE["Laws"], REPEALED]}))
    assert counts == {"laws": 3, "abandoned": 1, "articles": 5}
    with conn.cursor() as cur:
        cur.execute("SELECT moj_pcode, abandoned FROM law ORDER BY moj_pcode")
        assert cur.fetchall() == [("A0000001", False), ("L0060001", False), ("X0000001", True)]
        cur.execute("SELECT count(*), min(mime) FROM raw_document WHERE source_name = %s", (moj_law.SOURCE_NAME,))
        assert cur.fetchone() == (3, "text/markdown")
    assert _articles(conn, "X0000001") == [("10-2", "第一項\n第二項"), ("3", "沒有「第」字的條號")]


def test_reloading_an_amended_law_updates_and_drops_articles(conn):
    moj_law.load(conn, moj_law.parse_laws({"Laws": [REPEALED]}))
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO chunk (owner_type, owner_id, seq, text) "
            "SELECT 'law_article', id, 0, text FROM law_article"
        )
    moj_law.load(conn, moj_law.parse_laws({"Laws": [REPEALED]}))
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM chunk")
        assert cur.fetchone() == (2,)
    amended = {**REPEALED, "LawArticles": [{"ArticleType": "A", "ArticleNo": "第 3 條", "ArticleContent": "修正後"}]}
    moj_law.load(conn, moj_law.parse_laws({"Laws": [amended]}))
    assert _articles(conn, "X0000001") == [("3", "修正後")]
    with conn.cursor() as cur:
        cur.execute("SELECT count(*) FROM law")
        assert cur.fetchone()[0] == 1
        cur.execute("SELECT count(*) FROM chunk")
        assert cur.fetchone() == (0,)
