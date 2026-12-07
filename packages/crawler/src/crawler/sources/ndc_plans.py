"""國家施政計畫 — 國發會 (NDC) 行政院所屬各機關施政計畫 (爬公共政策, source B4).

NDC is Cloudflare-gated, so its pages are fetched with the headless browser (``crawler.browser``),
the one documented exception to the http.py rule. The top list is per-year sublists
(``112年度施政計畫(核定版)`` …); each sublist lists every agency's plan as a Download.ashx file on the
un-gated ``ws.ndc.gov.tw`` (fetched via http.py). Each year's plan mints a ``policy`` (policy-row
rule) and each agency PDF is a linked ``source`` with bold keywords (抓粗體).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from urllib.parse import urljoin

import psycopg

from crawler import browser
from crawler.html import select_content
from crawler.http import HttpClient
from crawler.sources import base, report

BASE = "https://www.ndc.gov.tw"

# Open these to see the data source (pages are Cloudflare-gated; open in a real browser):
WEBSITE_URL = "https://www.ndc.gov.tw/Content_List.aspx?n=2421206077EBB11F"  # 行政院所屬各機關施政計畫
LIST_URL = WEBSITE_URL
EXAMPLE_URL = "https://www.ndc.gov.tw/Content_List.aspx?n=B9A75B36FDBBBCCC"  # 112年度施政計畫(核定版)

SOURCE_NAME = "國家施政計畫"
PUBLISHER = "國家發展委員會"
REGION = "全國"

YEAR_CONTENT = ".data_midlle_sitemap"  # the per-year sublist container on the top page
FILE_CONTENT = ".news_box03_data"  # the agency file list on a year page
_FORMAT = re.compile(r"\b(odt|pdf|docx|doc|ods|xlsx|xls)\b", re.IGNORECASE)
_LEADING_NO = re.compile(r"^\d+\s*[-.]\s*")


@dataclass(frozen=True)
class Year:
    name: str
    url: str


@dataclass(frozen=True)
class AgencyFile:
    title: str
    pdf_url: str


def parse_year_list(html: bytes | str) -> list[Year]:
    """The per-year 施政計畫 sublists from the top page, deduped by URL."""

    node = select_content(html, YEAR_CONTENT)
    years: list[Year] = []
    seen: set[str] = set()
    for anchor in node.find_all("a", href=lambda h: h and "Content_List.aspx" in h):
        name = " ".join(anchor.get_text(" ", strip=True).split())
        if "施政計畫" not in name:
            continue
        url = urljoin(BASE, anchor["href"])
        if url in seen:
            continue
        seen.add(url)
        years.append(Year(name=name, url=url))
    return years


def _title_for(anchor) -> str:
    """The agency title near a 'pdf' download anchor, with format words and a leading number dropped."""

    node = anchor
    for _ in range(5):
        node = node.parent
        if node is None:
            break
        text = " ".join(_FORMAT.sub("", node.get_text(" ", strip=True)).split())
        text = _LEADING_NO.sub("", text)
        if len(text) >= 6 and ("施政" in text or "年度" in text or "計畫" in text):
            return text
    return ""


def parse_agency_files(html: bytes | str) -> list[AgencyFile]:
    """One AgencyFile per agency PDF (the 'pdf' download) on a year page, deduped by URL."""

    node = select_content(html, FILE_CONTENT)
    files: list[AgencyFile] = []
    seen: set[str] = set()
    for anchor in node.find_all("a", href=lambda h: h and "Download.ashx" in h):
        if anchor.get_text(strip=True).lower() != "pdf":
            continue
        url = anchor["href"] if anchor["href"].startswith("http") else urljoin(BASE, anchor["href"])
        if url in seen:
            continue
        seen.add(url)
        files.append(AgencyFile(title=_title_for(anchor), pdf_url=url))
    return files


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    from crawler import entities

    years = parse_year_list(browser.fetch_html(LIST_URL))
    totals = {"years": len(years), "policies": 0, "sources": 0, "links": 0, "keywords": 0}
    for year in years:
        with conn.cursor() as cur:
            policy_id, policy_created = entities.upsert_policy(
                cur, name=year.name, region=REGION, agency=PUBLISHER, url=year.url
            )
        totals["policies"] += int(policy_created)
        for item in parse_agency_files(browser.fetch_html(year.url)):
            response = client.get(item.pdf_url)
            if response.status_code != 200 or response.content[:5] != b"%PDF-":
                continue
            counts = report.store_pdf(
                conn,
                url=item.pdf_url,
                source_name=SOURCE_NAME,
                data=response.content,
                publisher=PUBLISHER,
                summary=item.title or year.name,
                policy_id=policy_id,
            )
            totals["sources"] += counts["sources"]
            totals["links"] += counts["links"]
            totals["keywords"] += counts["keywords"]
    return totals


base.register("ndc-plans", run)
