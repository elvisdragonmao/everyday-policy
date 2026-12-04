"""行政院施政方針與報告 — open-data dataset 98 (爬施政報告, source A4).

Dataset 98 is metadata only (``標題``, ``上版日期``, ``相關檔案``): the report content lives entirely
in the linked ``/File/{ID}`` PDFs, so each attachment is fetched and its text stored as a ``source``
(raw_text = extracted PDF text), with bold runs harvested into ``keyword`` (抓粗體) and one dated
``policy_event`` (stage 施政報告) anchored to it. Numbers in the prose are extracted later by the
Gemma pipeline stage, not here. Preferred over the HTML view B3 (same data, clean API metadata).
"""

from __future__ import annotations

import psycopg

from crawler.http import HttpClient
from crawler.sources import base, ey_opendata, report

DATASET = "98"
SOURCE_NAME = "行政院施政方針與報告"
STAGE = "施政報告"

# Open these to see the data source:
WEBSITE_URL = "https://www.ey.gov.tw/Page/5C208DA85C814C47"  # 施政方針與報告 page on ey.gov.tw (human view)
LIST_URL = "https://www.ey.gov.tw/NewOpenData/json/98"  # the open-data API for it (~122 records, metadata only)
EXAMPLE_URL = "https://www.ey.gov.tw/File/D5941370CFB8EEE7"  # one 相關檔案 report PDF


def fetch_pdf(client: HttpClient, url: str) -> bytes | None:
    """Download one attachment; return its bytes, or None if it did not come back 200."""

    response = client.get(url)
    if response.status_code != 200:
        return None
    return response.content


def load(conn: psycopg.Connection, record: dict, attachments: list[tuple[str, bytes]]) -> dict[str, int]:
    """Store each fetched report PDF as a source + its 施政報告 event + bold keywords."""

    title = ey_opendata.clean(record.get("標題"))
    published_at = ey_opendata.parse_roc(record.get("上版日期"))
    totals = {"sources": 0, "events": 0, "keywords": 0}
    for url, data in attachments:
        counts = report.store_pdf(
            conn,
            url=url,
            source_name=SOURCE_NAME,
            data=data,
            publisher=ey_opendata.AGENCY,
            summary=title or None,
            published_at=published_at,
            stage=STAGE,
        )
        for key in totals:
            totals[key] += counts[key]
    return totals


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    _url, records = ey_opendata.fetch_records(client, DATASET)
    totals = {"records": len(records), "sources": 0, "events": 0, "keywords": 0}
    for record in records:
        attachments: list[tuple[str, bytes]] = []
        for url in ey_opendata.comma_list(record.get("相關檔案")):
            data = fetch_pdf(client, url)
            if data is not None:
                attachments.append((url, data))
        counts = load(conn, record, attachments)
        for key in ("sources", "events", "keywords"):
            totals[key] += counts[key]
    return totals


base.register("ey-reports", run)
