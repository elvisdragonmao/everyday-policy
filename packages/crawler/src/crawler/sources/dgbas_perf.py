"""行政院主計總處 年度施政績效報告 — ASP.NET listing (爬施政報告, source C2).

Mixed targets: recent years link to a ``News_Content.aspx`` detail page that holds the PDF link;
older years link straight to a ``ws.dgbas.gov.tw/Download.ashx`` handler. Either way the handler
serves the PDF directly (verified: Content-Type application/pdf). Stored as a ``source`` with bold
keywords; numbers are the Gemma pipeline stage's job. Pages carry a UTF-8 BOM, so bytes are decoded
``utf-8-sig``.
"""

from __future__ import annotations

from dataclasses import dataclass
from urllib.parse import urljoin

import psycopg

from crawler.http import HttpClient
from crawler.sources import base, report

BASE = "https://www.dgbas.gov.tw"

# Open these to see the data source:
WEBSITE_URL = "https://www.dgbas.gov.tw/News.aspx?n=1132&sms=10588"  # 年度施政績效報告 list (human view)
LIST_URL = WEBSITE_URL
EXAMPLE_URL = "https://www.dgbas.gov.tw/News_Content.aspx?n=1132&s=235984"  # one report's detail page

SOURCE_NAME = "主計總處施政績效報告"
PUBLISHER = "行政院主計總處"


@dataclass(frozen=True)
class Entry:
    kind: str  # "detail" (News_Content page) | "file" (direct Download.ashx)
    url: str
    title: str


def _decode(content: bytes) -> str:
    return content.decode("utf-8-sig", "ignore")


def parse_listing(html: bytes | str) -> list[Entry]:
    """The report rows: detail-page links and direct download links, deduped by URL."""

    from bs4 import BeautifulSoup

    text = _decode(html) if isinstance(html, bytes) else html
    soup = BeautifulSoup(text, "lxml")
    entries: list[Entry] = []
    seen: set[str] = set()
    for anchor in soup.find_all("a", href=True):
        href = anchor["href"]
        if "News_Content.aspx" in href:
            kind = "detail"
        elif "Download.ashx" in href:
            kind = "file"
        else:
            continue
        url = href if href.startswith("http") else urljoin(BASE, href)
        if url in seen:
            continue
        seen.add(url)
        entries.append(Entry(kind=kind, url=url, title=" ".join(anchor.get_text(" ", strip=True).split())))
    return entries


def parse_detail(html: bytes | str) -> tuple[str, str] | None:
    """A detail page's (download_url, title), or None if it has no Download.ashx link."""

    from bs4 import BeautifulSoup

    text = _decode(html) if isinstance(html, bytes) else html
    soup = BeautifulSoup(text, "lxml")
    anchor = soup.find("a", href=lambda h: h and "Download.ashx" in h)
    if anchor is None:
        return None
    href = anchor["href"]
    url = href if href.startswith("http") else urljoin(BASE, href)
    title = soup.title.get_text(strip=True) if soup.title else ""
    return url, title.replace("-行政院主計總處", "").strip()


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    response = client.get(LIST_URL)
    response.raise_for_status()
    entries = parse_listing(response.content)
    totals = {"records": 0, "sources": 0, "keywords": 0}
    for entry in entries:
        download_url, title, external_id = entry.url, entry.title, entry.url
        if entry.kind == "detail":
            detail = client.get(entry.url)
            if detail.status_code != 200:
                continue
            parsed = parse_detail(detail.content)
            if parsed is None:
                continue
            download_url, detail_title = parsed
            title = detail_title or title
        pdf_response = client.get(download_url)
        if pdf_response.status_code != 200 or pdf_response.content[:5] != b"%PDF-":
            continue
        totals["records"] += 1
        counts = report.store_pdf(
            conn,
            url=download_url,
            source_name=SOURCE_NAME,
            data=pdf_response.content,
            publisher=PUBLISHER,
            summary=title or None,
            external_id=external_id,
        )
        totals["sources"] += counts["sources"]
        totals["keywords"] += counts["keywords"]
    return totals


base.register("dgbas-perf", run)
