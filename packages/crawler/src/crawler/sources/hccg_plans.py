"""新竹市政府 施政計畫 — HCCG file-download list (爬公共政策, source D3).

施政計畫 is a governance plan, so by the policy-row rule each year's plan mints a ``policy`` row; its
downloaded file(s) (PDF, or a ZIP of PDFs) are stored as ``source`` rows and linked by
``policy_source``, with bold keywords (抓粗體). A ZIP's inner PDFs become one source each.
"""

from __future__ import annotations

import psycopg

from crawler import entities
from crawler.http import HttpClient
from crawler.sources import base, hccg, report

LIST_ID = 30520

# Open these to see the data source:
WEBSITE_URL = "https://www.hccg.gov.tw/hccg/app/fileDownload/list?id=30520"  # 施政計畫 list (human view)
LIST_URL = hccg.list_url(LIST_ID)  # same, with pageSize so every year is on one page
EXAMPLE_URL = "https://www.hccg.gov.tw/hccg/app/data/doc?id=30520&module=GovernanceProject&detailNo=1&serno=202504080001&type=s"  # 114年度施政計畫

SOURCE_NAME = "新竹市施政計畫"
PUBLISHER = "新竹市政府"
REGION = "新竹市"


def load(conn: psycopg.Connection, item: hccg.FileItem, pdfs: list[tuple[str, bytes]]) -> dict[str, int]:
    """Create the policy and, for each PDF, a linked source with keywords."""

    with conn.cursor() as cur:
        policy_id, policy_created = entities.upsert_policy(
            cur, name=item.title, region=REGION, agency=PUBLISHER, url=item.doc_url
        )
    totals = {"policies": int(policy_created), "sources": 0, "links": 0, "keywords": 0}
    for name, data in pdfs:
        counts = report.store_pdf(
            conn,
            url=item.doc_url,
            source_name=SOURCE_NAME,
            data=data,
            publisher=PUBLISHER,
            summary=item.title,
            external_id=f"hccg:{item.serno}:{name}",
            policy_id=policy_id,
        )
        totals["sources"] += counts["sources"]
        totals["links"] += counts["links"]
        totals["keywords"] += counts["keywords"]
    return totals


def run(conn: psycopg.Connection, client: HttpClient, **_opts: object) -> dict[str, int]:
    response = client.get(LIST_URL)
    response.raise_for_status()
    items = hccg.parse_file_list(response.text)
    totals = {"records": len(items), "policies": 0, "sources": 0, "links": 0, "keywords": 0}
    for item in items:
        pdfs = hccg.pdfs_from_download(client, item.doc_url)
        if not pdfs:
            continue
        counts = load(conn, item, pdfs)
        for key in ("policies", "sources", "links", "keywords"):
            totals[key] += counts[key]
    return totals


base.register("hccg-plans", run)
