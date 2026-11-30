"""全國法規資料庫 (Laws & Regulations Database) loader.

Source: the bulk JSON downloads at law.moj.gov.tw. Each download is a ZIP containing one JSON
file (ChLaw.json for 法律, ChOrder.json for 命令) plus schema.csv / manifest.csv. The JSON is
UTF-8 **with a BOM** and shaped as::

    {"UpdateDate": "...", "Laws": [ { ...law... }, ... ]}

Per-law fields used here (names verbatim from the file's schema.csv):

    LawName          法規名稱
    LawLevel         法規位階  (憲法 / 法律 / 命令 ...)
    LawURL           法規網址  (the PCode is the ?pcode= query parameter, e.g. L0060001)
    LawModifiedDate  法規異動日期  (Gregorian YYYYMMDD, e.g. 20230628 — not ROC)
    LawAbandonNote   廢止註記
    LawArticles      法條  -> [{ArticleType, ArticleNo, ArticleContent}, ...]

ArticleType "A" is a real article (unique ArticleNo such as "第 1 條"); "C" is a chapter heading
with an empty ArticleNo and is skipped — law_article holds quotable articles only.
"""

from __future__ import annotations

import io
import json
import zipfile
from dataclasses import dataclass, field
from datetime import date
from typing import Any, Iterator
from urllib.parse import parse_qs, urlsplit

import httpx
import psycopg

from crawler.http import HttpClient
from crawler.raw import save_raw_document
from crawler.sources import base

LAW_JSON_URL = "https://law.moj.gov.tw/api/ch/law/json"
ORDER_JSON_URL = "https://law.moj.gov.tw/api/ch/order/json"
SOURCE_NAME = "全國法規資料庫"


@dataclass
class ArticleRecord:
    article_no: str
    text: str


@dataclass
class LawRecord:
    name: str
    moj_pcode: str | None
    level: str | None
    last_amended: date | None
    abandoned: bool
    articles: list[ArticleRecord] = field(default_factory=list)


def _pcode_from_url(url: str | None) -> str | None:
    if not url:
        return None
    values = parse_qs(urlsplit(url).query).get("pcode")
    return values[0] if values else None


def _parse_moj_date(value: str | None) -> date | None:
    """Parse the Gregorian YYYYMMDD dates used by this source; '' or junk -> None."""

    text = (value or "").strip()
    if len(text) != 8 or not text.isdigit():
        return None
    year, month, day = int(text[:4]), int(text[4:6]), int(text[6:8])
    try:
        return date(year, month, day)
    except ValueError:
        return None


def read_zip(raw: bytes) -> dict[str, Any]:
    """Extract the single JSON member from a 全國法規 download ZIP, handling the BOM."""

    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        json_names = [name for name in archive.namelist() if name.lower().endswith(".json")]
        if not json_names:
            raise ValueError("no JSON member in the 全國法規 zip")
        with archive.open(json_names[0]) as member:
            text = member.read().decode("utf-8-sig")
    return json.loads(text)


def parse_laws(data: dict[str, Any]) -> Iterator[LawRecord]:
    """Yield one LawRecord per law in a parsed 全國法規 JSON document."""

    for law in data.get("Laws", []):
        articles = [
            ArticleRecord(article_no=no, text=(article.get("ArticleContent") or "").strip())
            for article in (law.get("LawArticles") or [])
            if article.get("ArticleType") == "A"
            and (no := (article.get("ArticleNo") or "").strip())
        ]
        yield LawRecord(
            name=(law.get("LawName") or "").strip(),
            moj_pcode=_pcode_from_url(law.get("LawURL")),
            level=(law.get("LawLevel") or "").strip() or None,
            last_amended=_parse_moj_date(law.get("LawModifiedDate")),
            abandoned=bool((law.get("LawAbandonNote") or "").strip()),
            articles=articles,
        )


def fetch(
    client: HttpClient,
    conn: psycopg.Connection,
    *,
    url: str = LAW_JSON_URL,
    source_name: str = SOURCE_NAME,
) -> int:
    """Download the ZIP, unzip the JSON, and save it as a raw_document. Returns its id."""

    response = client.get(url)
    response.raise_for_status()
    data = read_zip(response.content)
    return save_raw_document(
        conn, url=url, source_name=source_name, raw_json=data, mime="application/json"
    )


def _upsert_law(cursor: psycopg.Cursor, record: LawRecord) -> int:
    if record.moj_pcode:
        cursor.execute(
            """
            INSERT INTO law (moj_pcode, name, level, last_amended)
            VALUES (%s, %s, %s, %s)
            ON CONFLICT (moj_pcode) DO UPDATE
              SET name = EXCLUDED.name,
                  level = EXCLUDED.level,
                  last_amended = EXCLUDED.last_amended
            RETURNING id
            """,
            (record.moj_pcode, record.name, record.level, record.last_amended),
        )
    else:
        cursor.execute(
            "INSERT INTO law (name, level, last_amended) VALUES (%s, %s, %s) RETURNING id",
            (record.name, record.level, record.last_amended),
        )
    return cursor.fetchone()[0]


def load(conn: psycopg.Connection, raw_document_id: int) -> dict[str, int]:
    """Read a saved raw_document and upsert its laws and articles. Returns row counts."""

    with conn.cursor() as cursor:
        cursor.execute("SELECT raw_json FROM raw_document WHERE id = %s", (raw_document_id,))
        row = cursor.fetchone()
    if row is None or row[0] is None:
        raise ValueError(f"raw_document {raw_document_id} has no raw_json")
    data = row[0]

    laws = 0
    articles = 0
    with conn.cursor() as cursor:
        for record in parse_laws(data):
            law_id = _upsert_law(cursor, record)
            laws += 1
            for article in record.articles:
                cursor.execute(
                    """
                    INSERT INTO law_article (law_id, article_no, text)
                    VALUES (%s, %s, %s)
                    ON CONFLICT (law_id, article_no) DO UPDATE SET text = EXCLUDED.text
                    """,
                    (law_id, article.article_no, article.text),
                )
                articles += 1
    return {"laws": laws, "articles": articles}


def _run(conn: psycopg.Connection, client: HttpClient, url: str) -> dict[str, int]:
    return load(conn, fetch(client, conn, url=url))


base.register("moj-law", lambda conn, client, **_opts: _run(conn, client, LAW_JSON_URL))
base.register("moj-order", lambda conn, client, **_opts: _run(conn, client, ORDER_JSON_URL))
