"""新竹市政府 施政績效報告 — HCCG file-download list (爬施政報告, source D5).

The ``id=30521`` list's downloads are per-year PDFs (older) or ZIPs of PDFs (recent). Each PDF is
stored as a ``source`` with bold keywords (抓粗體); numbers are the Gemma pipeline stage's job.
"""

from __future__ import annotations

import psycopg

from crawler.http import HttpClient
from crawler.sources import base, hccg, report

LIST_ID = 30521

# Open these to see the data source:
WEBSITE_URL = "https://www.hccg.gov.tw/hccg/app/fileDownload/list?id=30521"  # 績效報告 list (human view)
LIST_URL = hccg.list_url(LIST_ID)  # same, with pageSize so every year is on one page
EXAMPLE_URL = "https://www.hccg.gov.tw/hccg/app/data/doc?id=30521&module=GovernancePerformance&detailNo=1&serno=202503240001&type=s"  # 113年度績效報告

SOURCE_NAME = "新竹市施政績效報告"
PUBLISHER = "新竹市政府"


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    response = client.get(LIST_URL)
    response.raise_for_status()
    items = hccg.parse_file_list(response.text)
    totals = {"records": len(items), "sources": 0, "keywords": 0}
    for item in items:
        for name, pdf_bytes in hccg.pdfs_from_download(client, item.doc_url):
            counts = report.store_pdf(
                conn,
                url=item.doc_url,
                source_name=SOURCE_NAME,
                data=pdf_bytes,
                publisher=PUBLISHER,
                summary=item.title,
                external_id=f"hccg:{item.serno}:{name}",
            )
            totals["sources"] += counts["sources"]
            totals["keywords"] += counts["keywords"]
    return totals


base.register("hccg-perf", run)
