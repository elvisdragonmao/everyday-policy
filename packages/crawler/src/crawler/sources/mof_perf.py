"""財政部 施政績效報告 — HTML index of annual report PDFs (爬施政報告, source C1).

A single static page listing one PDF per 年度 (114→107). The hrefs are extension-less
``/download/{id}`` and the type lives only in the ``title`` attribute (``…(pdf格式)``); there is no
per-item date (page-level only). Each PDF is stored as a ``source`` with bold keywords (抓粗體);
numbers in the prose are the Gemma pipeline stage's job. Include-only: links are read from the
content container, not the whole page.
"""

from __future__ import annotations

from dataclasses import dataclass
from urllib.parse import urljoin

import psycopg

from crawler.html import select_content
from crawler.http import HttpClient
from crawler.sources import base, report

# Open these to see the data source:
WEBSITE_URL = "https://www.mof.gov.tw/multiplehtml/dd0a877d7a4b4b1cba1c067fee5ff3bd"  # 施政績效報告 index (human view)
LIST_URL = WEBSITE_URL  # the index is the listing (no separate API)
EXAMPLE_URL = "https://www.mof.gov.tw/download/c9e9c1396b864a28bde45f616eda5b13"  # 財政部114年度施政績效報告 PDF

SOURCE_NAME = "財政部施政績效報告"
PUBLISHER = "財政部"
CONTENT = ".article-page.paging-content"  # the main content region


@dataclass(frozen=True)
class Report:
    title: str
    url: str


def parse_listing(html: bytes | str) -> list[Report]:
    """One Report per 施政績效報告 PDF anchor in the content container, deduped by URL."""

    node = select_content(html, CONTENT)
    reports: list[Report] = []
    seen: set[str] = set()
    for anchor in node.find_all("a", href=True):
        href = anchor["href"]
        title = (anchor.get("title") or anchor.get_text(strip=True) or "").strip()
        if "/download/" not in href or "施政績效報告" not in title:
            continue
        url = urljoin(WEBSITE_URL, href)
        if url in seen:
            continue
        seen.add(url)
        name = title.replace("(pdf格式)", "").strip()
        reports.append(Report(title=name, url=url))
    return reports


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    response = client.get(LIST_URL)
    response.raise_for_status()
    reports = parse_listing(response.text)
    totals = {"records": len(reports), "sources": 0, "keywords": 0}
    for item in reports:
        pdf_response = client.get(item.url)
        if pdf_response.status_code != 200:
            continue
        counts = report.store_pdf(
            conn,
            url=item.url,
            source_name=SOURCE_NAME,
            data=pdf_response.content,
            publisher=PUBLISHER,
            summary=item.title,
        )
        totals["sources"] += counts["sources"]
        totals["keywords"] += counts["keywords"]
    return totals


base.register("mof-perf", run)
