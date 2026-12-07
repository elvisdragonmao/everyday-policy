"""全國法規資料庫 — central laws (``moj-law``) and orders (``moj-order``) (爬法案, source A1).

Based on the loader first written on ``pipeline/moj-law-loader``, ported to the source registry.

The site's open-data API serves the whole database as one ZIP per call, no parameters or paging:
``/api/ch/law/json`` (憲法 and 法律, ~1.4k laws, ~6 MB) and ``/api/ch/order/json`` (命令, ~10k
orders, ~26 MB). Inside is one UTF-8-**BOM** JSON file, ``{"UpdateDate": ..., "Laws": [...]}``,
plus ``schema.csv`` / ``manifest.csv``. Per law (names verbatim from schema.csv):

    LawName / LawLevel / LawCategory   法規名稱 / 位階 (憲法, 法律, 命令) / 類別
    LawURL                             法規網址; its ?pcode= (e.g. L0060001) is law.moj_pcode, the
                                       join key every other source's law link resolves to
    LawModifiedDate                    異動日期, Gregorian YYYYMMDD (not ROC)
    LawAbandonNote                     廢止註記: non-empty for a repealed law (~1 in 4)
    LawForeword                        前言
    LawArticles                        [{ArticleType, ArticleNo, ArticleContent}]: type "A" is an
                                       article (第 1 條, 第 10-2 條, or a bare 12), "C" a 編/章/節
                                       heading with an empty ArticleNo

What is stored:

- one ``raw_document`` per law: its JSON object, and as raw_text the plan's Markdown (``# 名稱``,
  前言 as a blockquote, headings as ``##``/``###``, ``**第 1 條**`` + text). No ``source`` row
  points at it, so ``pipeline chunk`` does not chunk it a second time; it chunks ``law_article``.
- ``law``, upserted on ``moj_pcode``, with ``abandoned`` set from 廢止註記.
- ``law_article``, one row per article, ``article_no`` in the codes ``pipeline link`` records
  for citations (``1``, ``10-2``), so a cited article resolves to its row. Articles a new version
  no longer has are deleted.

Gotcha: while the server regenerates a file it answers with a short error text (「由於另一個處理序正
在使用檔案…」) instead of the ZIP, so a body that is not a ZIP is retried.
"""

from __future__ import annotations

import io
import json
import re
import time
import zipfile
from dataclasses import dataclass
from datetime import date
from typing import Any, Iterable, Iterator
from urllib.parse import parse_qs, urlsplit

import psycopg

from crawler.http import HttpClient
from crawler.raw import save_raw_document
from crawler.sources import base

LAW_JSON_URL = "https://law.moj.gov.tw/api/ch/law/json"
ORDER_JSON_URL = "https://law.moj.gov.tw/api/ch/order/json"

# Open these to see the data source:
WEBSITE_URL = "https://law.moj.gov.tw/"
LIST_URL = "https://law.moj.gov.tw/api/swagger/docs/v1"  # the API spec; data at LAW_JSON_URL / ORDER_JSON_URL
EXAMPLE_URL = "https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=L0060001"  # 全民健康保險法

SOURCE_NAME = "全國法規資料庫"
DOWNLOAD_ATTEMPTS = 3
RETRY_WAIT_S = 10.0

_ARTICLE_NO = re.compile(r"^(?:第\s*)?(\d+)(?:\s*-\s*(\d+))?\s*(?:條)?$")
_SUB_HEADING = re.compile(r"^第\s*\S+\s*[節款目]")


@dataclass(frozen=True)
class Article:
    code: str
    text: str


@dataclass(frozen=True)
class Law:
    pcode: str
    name: str
    level: str | None
    url: str
    last_amended: date | None
    abandoned: bool
    articles: tuple[Article, ...]
    raw: dict[str, Any]


def download(client: HttpClient, url: str, *, attempts: int = DOWNLOAD_ATTEMPTS, wait_s: float = RETRY_WAIT_S) -> dict[str, Any]:
    """The parsed JSON inside the ZIP at ``url``, retrying a reply that is not a ZIP."""

    for attempt in range(1, attempts + 1):
        response = client.get(url)
        if response.status_code == 200 and response.content[:2] == b"PK":
            return read_zip(response.content)
        if attempt < attempts:
            time.sleep(wait_s)
    raise RuntimeError(f"{url} did not return a ZIP after {attempts} attempts: {response.content[:200]!r}")


def read_zip(data: bytes) -> dict[str, Any]:
    """Extract the single JSON member from a 全國法規 download ZIP, handling the BOM."""

    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        names = [name for name in archive.namelist() if name.lower().endswith(".json")]
        if not names:
            raise ValueError("no JSON member in the 全國法規 ZIP")
        return json.loads(archive.read(names[0]).decode("utf-8-sig"))


def article_code(article_no: str) -> str | None:
    """``第 1 條`` → ``1``, ``第 10-2 條`` → ``10-2``, a bare ``12`` → ``12``; None otherwise."""

    match = _ARTICLE_NO.match((article_no or "").strip())
    if match is None:
        return None
    return match.group(1) if match.group(2) is None else f"{match.group(1)}-{match.group(2)}"


def parse_laws(data: dict[str, Any]) -> Iterator[Law]:
    """One Law per entry that has a pcode; articles deduped by code (the later one wins)."""

    for raw in data.get("Laws") or []:
        url = (raw.get("LawURL") or "").strip()
        pcode = _pcode_from_url(url)
        name = (raw.get("LawName") or "").strip()
        if not pcode or not name:
            continue
        articles: dict[str, Article] = {}
        for item in raw.get("LawArticles") or []:
            if item.get("ArticleType") != "A":
                continue
            code = article_code(item.get("ArticleNo") or "")
            text = _clean(item.get("ArticleContent"))
            if code and text:
                articles[code] = Article(code=code, text=text)
        yield Law(
            pcode=pcode,
            name=name,
            level=(raw.get("LawLevel") or "").strip() or None,
            url=url,
            last_amended=_parse_date(raw.get("LawModifiedDate")),
            abandoned=bool((raw.get("LawAbandonNote") or "").strip()),
            articles=tuple(articles.values()),
            raw=raw,
        )


def to_markdown(raw: dict[str, Any]) -> str:
    """The plan's Markdown for one law: title, 前言 as a blockquote, headings, then each article."""

    lines = [f"# {(raw.get('LawName') or '').strip()}"]
    foreword = _clean(raw.get("LawForeword"))
    if foreword:
        lines += ["", *(f"> {line}" if line else ">" for line in foreword.split("\n"))]
    for item in raw.get("LawArticles") or []:
        text = _clean(item.get("ArticleContent"))
        if item.get("ArticleType") == "C" and text:
            heading = " ".join(text.split())
            lines += ["", f"{'###' if _SUB_HEADING.match(heading) else '##'} {heading}"]
        elif item.get("ArticleType") == "A" and text:
            lines += ["", f"**{' '.join((item.get('ArticleNo') or '').split())}**", "", text]
    return "\n".join(lines) + "\n"


def load(conn: psycopg.Connection, laws: Iterable[Law]) -> dict[str, int]:
    """Save each law's raw_document, upsert its law row and replace its articles. Idempotent."""

    counts = {"laws": 0, "abandoned": 0, "articles": 0}
    for law in laws:
        save_raw_document(
            conn,
            url=law.url,
            source_name=SOURCE_NAME,
            raw_json=law.raw,
            raw_text=to_markdown(law.raw),
            mime="text/markdown",
        )
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO law (moj_pcode, name, level, last_amended, abandoned)
                VALUES (%s, %s, %s, %s, %s)
                ON CONFLICT (moj_pcode) DO UPDATE
                  SET name = EXCLUDED.name, level = EXCLUDED.level,
                      last_amended = EXCLUDED.last_amended, abandoned = EXCLUDED.abandoned
                RETURNING id
                """,
                (law.pcode, law.name, law.level, law.last_amended, law.abandoned),
            )
            law_id = cur.fetchone()[0]
            cur.executemany(
                """
                WITH changed AS (
                    INSERT INTO law_article (law_id, article_no, text) VALUES (%s, %s, %s)
                    ON CONFLICT (law_id, article_no) DO UPDATE SET text = EXCLUDED.text
                    WHERE law_article.text IS DISTINCT FROM EXCLUDED.text
                    RETURNING id
                )
                DELETE FROM chunk USING changed
                WHERE owner_type = 'law_article' AND owner_id = changed.id
                """,
                [(law_id, article.code, article.text) for article in law.articles],
            )
            cur.execute(
                """
                WITH removed AS (
                    DELETE FROM law_article WHERE law_id = %s AND NOT (article_no = ANY(%s))
                    RETURNING id
                )
                DELETE FROM chunk USING removed
                WHERE owner_type = 'law_article' AND owner_id = removed.id
                """,
                (law_id, [article.code for article in law.articles]),
            )
        counts["laws"] += 1
        counts["abandoned"] += int(law.abandoned)
        counts["articles"] += len(law.articles)
    return counts


def run_laws(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    return load(conn, parse_laws(download(client, LAW_JSON_URL)))


def run_orders(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    return load(conn, parse_laws(download(client, ORDER_JSON_URL)))


def _pcode_from_url(url: str) -> str | None:
    # The query key is case-inconsistent across sources (pcode= / PCode=); the code itself is upper.
    query = {key.lower(): values for key, values in parse_qs(urlsplit(url).query).items()}
    values = query.get("pcode")
    return values[0].strip().upper() if values and values[0].strip() else None


def _parse_date(value: Any) -> date | None:
    """Gregorian YYYYMMDD; '' or junk -> None."""

    text = str(value or "").strip()
    if len(text) != 8 or not text.isdigit():
        return None
    try:
        return date(int(text[:4]), int(text[4:6]), int(text[6:8]))
    except ValueError:
        return None


def _clean(value: Any) -> str:
    """Normalize the source's \\r\\n line breaks and strip the padding around a block."""

    return str(value or "").replace("\r\n", "\n").replace("\r", "\n").strip()


base.register("moj-law", run_laws)
base.register("moj-order", run_orders)
