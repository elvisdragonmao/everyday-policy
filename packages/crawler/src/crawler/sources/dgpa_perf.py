"""行政院人事行政總處 施政績效報告 — two-stage HTML (爬施政報告, source C3).

The ``uid=98`` list mixes 施政計畫 and 施政績效 rows; we take the 施政績效 ones. Each is a detail page
(``information?uid=98&pid=XXXXX``) carrying a date (``115.03.19``) and one linked ``/FileConversion``
PDF. The PDF is stored as a ``source`` (deduped by its pid) with bold keywords (抓粗體); numbers are
the Gemma pipeline stage's job. Include-only: list rows come from the ``.news-list`` container.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from urllib.parse import urljoin

import psycopg

from crawler.dates import roc_to_date
from crawler.html import select_content
from crawler.http import HttpClient
from crawler.sources import base, report

BASE = "https://www.dgpa.gov.tw"

# Open these to see the data source:
WEBSITE_URL = "https://www.dgpa.gov.tw/informationlist?uid=98"  # 施政計畫/施政績效 list (human view)
LIST_URL = WEBSITE_URL
EXAMPLE_URL = "https://www.dgpa.gov.tw/information?uid=98&pid=12916"  # 114年度施政績效報告 detail page

SOURCE_NAME = "人事行政總處施政績效報告"
PUBLISHER = "行政院人事行政總處"
CATEGORY = "施政績效"
LIST_CONTENT = ".news-list"

_PID = re.compile(r"[?&]pid=(\d+)")
# A leading ROC date and the 施政績效/施政計畫 category, e.g. "115.03.19 施政績效 <title>".
_ROW = re.compile(r"^\s*(\d{2,3}[./-]\d{1,2}[./-]\d{1,2})\s+(\S+)\s+(.*)$", re.S)


@dataclass(frozen=True)
class Item:
    pid: str
    detail_url: str
    title: str
    date: object  # datetime.date | None


def parse_listing(html: bytes | str) -> list[Item]:
    """The 施政績效 rows in the uid=98 list, deduped by pid."""

    node = select_content(html, LIST_CONTENT)
    items: list[Item] = []
    seen: set[str] = set()
    for anchor in node.find_all("a", href=True):
        pid_match = _PID.search(anchor["href"])
        if pid_match is None or "information?" not in anchor["href"]:
            continue
        text = " ".join(anchor.get_text(" ", strip=True).split())
        row = _ROW.match(text)
        if row is None or row.group(2) != CATEGORY:
            continue
        pid = pid_match.group(1)
        if pid in seen:
            continue
        seen.add(pid)
        try:
            when = roc_to_date(row.group(1))
        except ValueError:
            when = None
        items.append(Item(pid=pid, detail_url=urljoin(BASE, anchor["href"]), title=row.group(3).strip(), date=when))
    return items


def parse_detail(html: bytes | str) -> str | None:
    """The absolute /FileConversion PDF URL on a detail page, or None if absent."""

    from bs4 import BeautifulSoup

    anchor = BeautifulSoup(html, "lxml").find("a", href=lambda h: h and "FileConversion" in h)
    return urljoin(BASE, anchor["href"]) if anchor else None


def load(conn: psycopg.Connection, item: Item, pdf_bytes: bytes) -> dict[str, int]:
    return report.store_pdf(
        conn,
        url=item.detail_url,
        source_name=SOURCE_NAME,
        data=pdf_bytes,
        publisher=PUBLISHER,
        summary=item.title,
        published_at=item.date,  # type: ignore[arg-type]
        external_id=f"dgpa:{item.pid}",
    )


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    response = client.get(LIST_URL)
    response.raise_for_status()
    items = parse_listing(response.text)
    totals = {"records": len(items), "sources": 0, "keywords": 0}
    for item in items:
        detail = client.get(item.detail_url)
        if detail.status_code != 200:
            continue
        pdf_url = parse_detail(detail.text)
        if pdf_url is None:
            continue
        pdf_response = client.get(pdf_url)
        if pdf_response.status_code != 200:
            continue
        counts = load(conn, item, pdf_response.content)
        totals["sources"] += counts["sources"]
        totals["keywords"] += counts["keywords"]
    return totals


base.register("dgpa-perf", run)
